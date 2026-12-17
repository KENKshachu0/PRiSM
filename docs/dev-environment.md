# 开发环境

管理与玩家前端统一位于 `packages/prism-web`，采用 React + Vite，后端由 `packages/server` 的统一服务提供。开发和发布均不再依赖 Flutter 后台或 Flutter SDK。

当前工作区位于 `/workspace/PRiSM`，已安装 Bun 1.4.2。Koishi 和 AstrBot 子模块是可选机器人集成，不影响 React 后台开发。

## 启动

```bash
bun install
bun run dev:all
```

`dev:all` 构建 React 静态资源、生成被 Git 忽略的本地平台配置、应用本地 D1 迁移，然后启动 Wrangler API 和 Vite。平台开发数据库位于 `.wrangler`，不使用独立 runtime 的 `PRISM_SQLITE_PATH`。

- API 健康检查：`http://127.0.0.1:8787/api/v1/health`。
- 店铺后台：`http://localhost:5173/merchant`。
- 玩家页面：`http://localhost:5173/t/:shopCode`。

可通过 `PORT` 和 `WEB_PORT` 分别修改 API 和前端端口，代理与允许来源同步调整。平台登录需配置真实 OAuth 凭据；本地配置和数据库不提交到 Git。可用 `ASTRBOT_DIR` 指定可选 AstrBot 目录；Ctrl+C 或 SIGTERM 会停止开发进程。

`bun run dev:local` 提供基于 Bun 原生 `Bun.serve` + `bun:sqlite` 的本地独立服务端运行时（入口为 `packages/server/src/serve.ts` / `local-server.ts`），支持离线单店开发与接口调试，自动初始化 SQLite 表结构及默认店铺计费配置。机台直连 `/io/ws` 需要 Durable Object，请用 `wrangler dev` 调试。

## 检查与发布

```bash
bun test --timeout 30000
bun run typecheck
bun run check:platform
```

平台测试涉及 Miniflare，首次启动使用 30 秒测试超时。`check:platform` 构建 React 并进行 Worker dry-run，不部署线上。

## 真实 Home Assistant 与 HINATA IO 的端到端测试

单元测试里的 Home Assistant、IO 都是模拟的。设备状态相关的改动（实时 / 非实时两种模式、店铺 Hub、看板、玩家页、App Clip）另有一套不模拟任何一端的端到端测试，在 `scripts/e2e-ha/`：Home Assistant 官方镜像跑在 docker，平台跑在 `wrangler dev`，HINATA IO 是子模块 `clients/hinata-io` 的 `remote.rs` / `ha.rs` 原样编译成 macOS 可执行文件（`tools/mac-test` 的 `io_sim`），Bot 是 `packages/koishi-plugin`（独立仓库的子模块）的真实代码（`scripts/e2e-ha/bot-sim.ts`，只把 Koishi 本身换成替身），页面由 Playwright 的真实 Chromium 打开，App Clip 一侧是子模块 `clients/hinata_go` 里的 `PrismAPI` 与 `MachineLoginViewModel` 原样编译的 macOS 检查（`test/native/run-prism-real-check.sh`，真实 `URLSessionWebSocketTask`）。断言只看真实组件做了什么：WebSocket 收到的帧、D1 里的行，以及 Home Assistant 自己的访问日志里平台读了哪些实体。启动、造数据和各脚本的用法见 `scripts/e2e-ha/README.md`。

这套测试不进 CI（需要 docker、固件仓库和浏览器），改动设备状态、Hub 或看板 / 玩家页读取路径后在本机跑一遍。已用它验证：平台在真实 Home Assistant 上自动建只读账号（管理员令牌 `ready`，非管理员令牌 `needs_admin`）；实时设备在 HA 变化后几十毫秒内推送到看板与玩家页，且平台对它们零读取；非实时设备只在进入页面、刷新、操作后读一次；两个监听器的去重与让位；平台给监听器断电即刻让位；HA 重启与 IO 掉线后的降级与恢复；90 秒租约到期后自动转为非实时；平台自动建的只读令牌在真实 Home Assistant 上能读不能控，功能上线前存下的旧连接在 IO 上线时被自动补建；用插件真实代码跑的 Bot 当监听器（Bot 优先于机台、让位期间看板没有空窗、同一变化只推一次、平台管理员改监听器数量而店主不能）；第一个 HA 地址不可达时靠连接超时转到下一个（10 秒内实时）；空闲自动关机对实时设备和没有任何存储状态的设备都生效。

本地 `wrangler dev` 的状态放在 `.e2e/state`。要从头来过时，先停掉 wrangler，删除 `.e2e/state/v3/do/prism-platform-ShopHub` 并清空 D1 的 `ha_event_connections`（Hub 是这张表的唯一写入者，只清其一会留下与 Hub 不一致的「实时」记录），细节见 `scripts/e2e-ha/README.md`。这套测试还抓到过一个真实缺陷：Hub 的 `alarm()` 在处理完到期的空闲检查之前就调用了 `schedule()`，把下一次闹钟设到了过去，之后再也没有闹钟唤醒租约检查（修复与回归测试见 `shop-hub.test.ts`）。

版本号统一使用根 `package.json` 的 SemVer。`bun run version:bump patch` 不再依赖其他前端仓库。`bun run deploy:beta` 构建 React、生成平台配置后自动进入维护模式、阻断旧写入、记录 D1 恢复书签、应用迁移并完成 UTC 数据转换；健康验证通过后恢复服务。失败保持维护。需预先配置 Cloudflare 与平台登录凭据，详情见 [自动维护部署](deployment.md#自动维护部署)。

## UTC 与位置时区

业务统一使用 UTC；React 编辑和展示按店铺时区转换。「设置 → 位置校验」中的「手动设置时区」默认关闭，按已保存的店铺位置自动识别。「保存地理围栏」只提交改过的坐标或半径。「保存时区设置」只提交所选时区或恢复自动模式的指令。两个表单独立校验，保存时保留另一个表单的草稿。

事务迁移 `utc-pricing-data-v1` 等价转换当前规则、历史版本及账单的时间解释，保留金额和会话绑定。已有店铺通过 `shop-location-time-zone-v1` 补齐位置时区；两个迁移均有一次性标记，重复执行不会再次偏移，失败整批回滚。独立 SQLite 迁移可用 `bun run scripts/migrate-pricing-utc.ts data/dev.sqlite`。

相关说明见 [UTC 时间约定](utc-time-contract.md)、[计费空白时段分析](billing-gap-analysis.md) 和 [部署指南](deployment.md)。

移除旧后台后，627 项 Bun 测试、TypeScript 检查、React 构建和 Worker dry-run 打包通过。实际以 `PORT=8792 WEB_PORT=5175` 启动 `dev:all`，后台、玩家页面和 API 代理均返回 HTTP 200；退出后两个端口均释放。未执行线上部署。

多平台身份升级需应用 `0030_platform_identity_bindings.sql`，`dev:all` 会应用本地迁移。Bot 需使用此版 Koishi 源码／构建包；平台标识不再手填，由消息适配器提供。迁移保留旧身份，店主在设置中主动预览和执行转换。

本轮主仓库 635 项 Bun 测试和 Koishi 插件 51 项测试通过；两个仓库类型检查、React／Worker 和 Koishi 构建通过。本地 `dev:all` 已应用 0030，绑定表及所有权触发器可用，React 与 API 代理返回 HTTP 200。身份转换测试覆盖冲突、过期预览、整批回滚、相同玩家去重及操作重放；已在计费时重新开启强制绑定不会阻止结账。本轮未部署线上，也未发布 npm。

## 后台管理界面与设计规范

店铺后台（`/merchant/*`）与平台管理后台（`/admin`）共享统一的管理外壳 [AdminShell.tsx](../packages/prism-web/src/ui/AdminShell.tsx)，样式作用域限定在 `.admin-shell` 与 `.admin-modal`（位于 [styles.css](../packages/prism-web/src/styles.css)），不影响玩家端扫码页面（`/m/*`、`/t/*`）与 App Clip 区块呈现：

- **配色与表面层次**：参考 Material 3 / Gemini 浅色与深色 tonal 层次（亮色画布 `#F8FAFD` + 无描边纯白 `16px` 圆角卡片与柔和阴影；暗色画布 `#13151A` + `#1E2025` 卡片），主选中态采用 `#D3E3FD` / `#0B57D0`（暗色 `#1E3A5F` / `#A8C7FA`），引导高亮与图示辅助色统一为 Gemini 紫靛色（`#6750A4` / 暗色 `#D0BCFF`），表单输入采用 tonal 填充并在聚焦时切为卡片底色与蓝色高亮边框。
- **可折叠侧栏与移动端顶栏**：宽屏/横屏下（`lg` 及以上）无顶栏，所有状态与操作归入与画布同底色、无竖向分割线的左侧可折叠导航栏（状态持久化在 `localStorage` 的 `prism.admin.sidebarCollapsed`），侧栏底部统一收拢运行状态灯、中英文切换、店铺状态摘要、快捷入口与退出按钮；竖屏/窄屏下（`< lg`）显示紧凑吸顶顶栏（含菜单按钮、当前页面标题、中英文切换与运行状态灯）与滑出抽屉导航。
- **统一控件原语**：[shared.tsx](../packages/prism-web/src/ui/merchant/shared.tsx) 与 [styles.css](../packages/prism-web/src/styles.css) 提供胶囊按钮（`button` / `primary` / `buttonSolid` / `buttonDanger` / `buttonQuiet`）、胶囊分段按钮组（`.admin-segmented` / `.admin-seg-btn`）、tonal 输入框、自定义 Material 3 开关（`.admin-switch`，用于单项布尔开关）、复选框（仅用于多选列表与危险确认）与单选框（作用域限定在 `.admin-shell` 与 `.admin-modal`，排除 `.sr-only` 自定义开关）、`28px` 圆角弹窗与无外框表格；仪表板、玩家、资源（含资源编辑弹窗侧栏与能力卡片）、计费、资产、历史、设置与平台管理页统一使用胶囊导航、胶囊分段控制、胶囊筛选与语义状态徽章。

## 商户设置页

React 商户工作台的「设置」按六个分类组织，分类写入 URL 的 `group` 参数，可直接链接与使用浏览器前进／后退。桌面为左侧分类导航，手机为横向导航；标题右侧有「开店指引」入口；分类切换保留当前页面内的输入和新建凭据，离开设置页或刷新不保留未保存草稿。

| 分类 | 内容 |
| --- | --- |
| 基本资料（`general`，默认） | 名称、封面与位置校验入口 |
| 营业与计费（`billing`） | 没有余额货币时只显示「快速创建计费」向导；之后为说明（哪里设了方案哪里计费）与前台收银，没有整店计费开关。开启前台收银时还要选「前台资源」；各资源组（含默认资源组）的方案在「资源」页的「编辑」里修改 |
| 玩家与身份（`players`） | 玩家进店身份策略（要求绑定 / 网页账号即可，绑定下有「只允许已有档案」高级项，见[开店指引](merchant-setup-guide.md)）、可自定义并实时预览的绑定提示、新玩家礼物（无礼物时链接到「资产 → 礼物」）；折叠的身份转换工具 |
| 位置校验（`location`） | 自动生效状态（蓝牙信标优先、无在线信标自动回退 GPS）、入场/离场/资源操作三个独立开关、蓝牙信标池在线状态与默认感应距离、GPS 地图与围栏半径、店铺时区（自动或手动）、单独覆盖定位的资源列表 |
| 设备与连接（`devices`） | 投币冷却、闲置自动关机（启用、闲置判定时长、店里有人时的处理）、折叠的 TTLock 账号连接（标题显示是否已连接） |
| 数据管理（`data`） | JSON 备份与恢复 |
| 成员与权限（`members`） | 店铺成员与操作权限 |

各表单有独立保存入口。保存前读取最新配置，仅合并当前表单负责的字段，防止保存一个分类时连带提交其他分类的未保存修改。设置页仍只对店铺 owner 开放；业务时间和计费规则的 UTC 约定不变，平台身份转换不会自动执行。

设置页重组验证：635 项 Bun 测试、TypeScript 检查、React 构建与 Worker dry-run 通过。本地浏览器检查覆盖六组导航、URL／前进后退、独立保存、保留草稿与一次性凭据、390px 手机布局，以及隐藏地图展开和窗口缩放后的居中。

跨客户端时间检查：业务与 SQL 保持 UTC，事件响应输出店铺偏移 ISO 时间。商户／Bot 显示店铺时间，玩家个人时间显示设备时区。Swift 源码位于子模块 `clients/hinata_go`，Foundation 时间回归可运行 `test/native/run-prism-time-check.sh`；完整 iOS 编译需 macOS／Xcode。详见 [客户端时间约定](client-time-contract.md)。

测试 MuNET 首次注册流程可使用 React 平台管理员「管理 → 删除账号」入口，无需手改数据库。清理范围、重新注册行为与负责人接管规则见 [删除测试账号](admin-account-deletion.md)。

## 账号页面与 CI 回归检查

平台账号总览使用 `GET /api/v1/account`，成功时 API 响应体应为
`{ "data": { "identities": [...], "passkeys": [...] } }`。
`GET /api/v1/me` 则返回 `{ "data": { "user": ... } }`。
顶层服务在 `/api/v1` 挂载 `userRouter` 以暴露账号总览；**不得**再把整个
`userRouter` 挂载到 `/api/v1/account`，否则其根路由会抢先返回用户资料，
导致 React 账号页面的列表无法渲染。

GitHub Actions 的 `test` job 逐文件隔离运行 Bun 测试，其中
`packages/server/test/platform-routes.test.ts` 还通过生产用
`createApp()` 验证账号总览、用户资料与未登录行为及统一 `data` 包装，
避免只测试单独挂载的子路由而漏掉顶层路径冲突。随后执行 TypeScript 检查、
Web 构建和 Worker dry-run。

## 玩家列表余额回归

店铺管理的 `GET /api/v1/shops/:shopCode/staff/players` 返回
`data.players[]`，每项必须包含 `walletTotal`（人民币元值，保留两位小数）、
`activeSessionId`、`hasUnpaidSession` 与 `identities`；前台档案可带
`paymentMode: "cashier"`。余额从 SQL 查询中的货币资产持有数据计算，
后端在序列化边界把整数分值转换为元值。没有可用余额时返回数字 `0`，
不能省略字段或返回 `null`（前端会将缺失值显示成 `—`）。
玩家创建与状态更新使用较小的管理 DTO，不可复用它来缩减列表响应。

`packages/server/test/shop-billing-routes.test.ts` 通过生产 `createApp()`
检验有余额与零余额玩家、身份、当前会话和响应 `data` 包装。

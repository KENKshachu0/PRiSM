# 身份组与启动器游戏的开放范围

## 身份组

身份组是店铺级的一组玩家，**成员完全由持有的资产决定**：持有组内任意一个资产就属于该组。没有手工成员名单：发放、兑换、购买资产即加入，过期、归档、扣完即退出。判断只读不扣。

- 只算当前生效的持有：数量大于 0、持有与资产定义都在有效期内、资产定义未归档。设置了「对玩家隐藏」的资产照样算数（隐藏只影响背包展示）。
- 只有本店状态为 `active` 的玩家属于任何身份组。
- 规则本身是纯函数 `identityGroupIdsOf`（`packages/core/src/identity-groups.ts`）。服务端唯一的查询入口是 `playerIdentityGroupIds(db, shopId, playerId)`（`packages/server/src/resources/identity-groups.ts`）。**新功能要「只对部分玩家开放」时，存身份组 id，调用这个入口，不要自己查背包。**
- 数据表 `identity_groups`（迁移 `0071`）。身份组随[店铺数据导出](shop-data-transfer.md)（v8 起，业务备份与仅配置都包含），启动器游戏里引用的组编号在导入后继续有效。

管理界面在商户后台「资产与兑换 → 身份组」。新增、修改和删除各是一个事件（`identity_group.*`，见 [architecture.md](architecture.md) 的「事件与副作用」）。接口（店员权限；只读账号只能读）：

| 接口 | 说明 |
| --- | --- |
| `GET /api/v1/shops/:shopCode/staff/identity-groups` | `{ identityGroups: [{ id, name, assets: [{ type, code }] }] }` |
| `PUT .../identity-groups/:id` | `{ name, assets }`；名称 1–40 字且店内唯一（`409 IDENTITY_GROUP_NAME_TAKEN`），资产 1–50 个且必须存在 |
| `DELETE .../identity-groups/:id` | 仍被游戏、现行计费档位或待生效调价计划引用时 `409 IDENTITY_GROUP_IN_USE`，提示引用来源 |

D1 和本地 SQLite 在写入时检查计费档位的身份组引用。保存方案或调价计划与删除身份组并发时，先提交的操作生效，后提交的操作会因 `IDENTITY_GROUP_NOT_FOUND` 或 `IDENTITY_GROUP_IN_USE` 回滚。D1 部署需应用 `20261214051346_identity_pricing.sql`。

商户可以在按时计费方案里使用已有身份组设置不同的时段价格。见[方案内身份档位](pricing-sessions.md#方案内身份档位与开场确认)。

## 游戏配置

启动器（`host` 能力）的每个程序有 `name`、`path`，以及可选的玩家设置。

`name` 是**平台与机台指代这个程序的代号**，不是给人看的名字：切换指令、默认启动项和启动器上报的当前程序都用它。后台不让填也不显示它，新增游戏时自动生成（`g-` 加 8 位随机字符），已有程序保留原值。要给人看的地方（扫码页、启动器面板、切换与自动重启的 Bot 播报和操作记录）一律用 `title`，没有 `title` 的旧条目才用代号代替。接口仍按 `name` 指定程序。

| 字段 | 含义 | 省略时 |
| --- | --- | --- |
| `title` | 游戏名称（最多 40 字） | 用 `name` |
| `controls` | 该游戏运行时玩家的页面，二选一：`cabinet`（刷卡、投币，取决于资源支持哪些）或 `text`（文字输入） | `cabinet` |
| `access` | 谁能在扫码页**启动**它：`{mode:"none"}`、`{mode:"everyone"}`、`{mode:"groups",groupIds}` | `none` |

刷卡投币与文字输入刻意做成互斥：需要刷卡投币的游戏一般不需要打字，两套操作叠在一页也难看。

这些字段只在平台使用，下发给机台的 `node.setConfig` 仍只有 `name` 与 `path`。保存时引用的身份组必须存在（`422 IDENTITY_GROUP_NOT_FOUND`）。`PUT` 是整份替换：不带这些字段的写入会把它们清掉。

只有当至少一个程序写了 `controls` 或开放了 `access` 时，扫码页才会读启动器状态；否则页面和查询开销与以前完全一样。

## 两种权限分开判断

- **能不能启动**：看 `access`。不能启动的游戏不出现在玩家的菜单里。
- **能不能操作**：只看**当前运行**的游戏的 `controls`，沿用资源原有的入场、计费、位置校验，不看身份组。所以员工开着一个未开放的游戏时，正在使用机台的玩家照样能刷卡、投币或输入文字。

`cabinet` 下的刷卡、投币还要求资源本身支持。当前运行的程序不在列表里或没有程序在运行时，按默认的刷卡、投币显示。启动器离线、停用或处于维护模式时同样按默认显示，且没有游戏菜单和文字输入。

玩家可以从自己无权启动的游戏切到别的游戏；确认框会写明切走后无法切回。

## 扫码页与玩家动作

页面组合见 `resources/page-blocks/games.ts`：

- 游戏菜单是一个 `style: "capsule"` 的 `menu` 按钮，作为 `blocks` 的最后一块下发。只在玩家已可使用资源（已入场、未停用、设备未关机）、启动器可操作、且至少有一个可切换到的其他游戏时下发。当前游戏即使无权启动也列在菜单里（选中态）。
- 当前游戏是 `text` 时不下发刷卡与投币，只下发文字输入分区（标题、输入框、「发送到机台」、确认与返回键）；它走启动器，直连 IO 未连接也能用。区块 id 带程序代号，换游戏后之前没发出的内容不会带到下一个游戏。

动作走 `POST /session/action`，每次执行时重新判断，页面过期不作数：

| action | payload | 执行 |
| --- | --- | --- |
| `game.switch` | `{ game, program }` | `host.switch`；`game` 必须是此刻该玩家可启动的其他游戏，否则 `GAME_NOT_AVAILABLE` |
| `game.text` | `{ text, program }`，1–100 字 | `host.text`；当前游戏必须是 `text` |
| `game.key` | `{ gameKey: "enter" \| "escape", program }` | `key.press`（VK 13 / 27）；同上 |

`program` 是玩家页面上显示的当前程序（没有时为空串）。与此刻实际运行的不一致时 `GAME_CHANGED`，避免文字发进别人刚切过去的游戏。启动器不可操作时 `GAME_CONTROL_UNAVAILABLE`。限流、`operationId` 防重复、位置与计费校验与其他设备动作相同；店员接口不接受这三个动作（用启动器指令）。

玩家输入的文字只发给机台（`transient`），操作记录里只留长度。切换、按键和文字发送按玩家记入设备事件。

## 刷新

启动器上线、离线、当前程序变化、进出维护模式时通知该机台的扫码页（`event.pageChanged`）。平台发出的切换指令成功后立即记下新程序，操作回答里的页面就是切换后的。身份组或机台配置保存后也会通知页面。

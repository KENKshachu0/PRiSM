# 玩家扫码页

扫码页长什么样只由平台决定。`packages/server/src/resources/page.ts` 是唯一决定页面内容的地方，客户端（网页、App Clip）只负责把它画出来。日常改按钮、文案、表单、布局或显示条件不需要发客户端。

启动器游戏（切换、文字输入、开放范围与身份组）的规则见 `docs/identity-groups.md`。

## 页面只在服务端拼

任何玩家页面和流程都在服务端用预设组件组合出来，网页和 App Clip 只实现组件本身。不要在 `prism-web` 里为某个业务手写页面或绕过页面接口直接拼数据：那样 App Clip 看不到它。这样一次服务端改动两端同时生效，App Clip 不需要过 Apple 审核。只有现有组件确实表达不了时才新增组件，新组件应当通用（不绑定某个业务），两端一起实现；新组件本身需要发一次 App Clip。新增的字段同样要由服务端说了算：放在哪由区块顺序（或 `footer`）决定，长什么样由 `style` 等字段决定，按下做什么由动作与能力字段决定。客户端不按内容猜布局或样式，也不为某一端单独加规则；各端只决定用本平台的什么控件画出同一个意思。

## 代码在哪

| 内容 | 位置 |
| --- | --- |
| 区块类型、容器遍历、表单校验与提交内容、图片地址规则 | `packages/page-protocol`（服务端与网页共用同一份） |
| 决定显示哪些区块 | `packages/server/src/resources/page.ts`（扫码页）、`shop-page.ts`（店铺主页与账号面板页） |
| 各业务区块怎么填 | `packages/server/src/resources/page-blocks/` |
| 页面文案与英文翻译、绑定提示渲染 | `packages/server/src/resources/page-text.ts` |
| 区块构造器 `pageUi`（原有页面也用它构造基础区块） | `packages/server/src/resources/page-ui.ts` |
| 网页渲染：一类区块一个组件，`BlockView.tsx` 分发 | `packages/prism-web/src/ui/page-blocks/`（`ShopPage.tsx`、`PlayerAccount.tsx`、`PlayerAccountMenu.tsx` 共用） |
| App Clip：模型 `PrismPage.swift`、表单规则 `PrismPageForm.swift`、一类区块一个视图 | `clients/hinata_go` 子模块 `ios/PrismClip/`（视图在 `Page/`，`ClipPageView.swift` 分发） |

新增一种区块：在 `page-protocol` 加类型，两端各加一个组件并在分发处加一行，App Clip 的 `PrismPage.swift` 同步模型。只用现有区块拼新页面则只改服务端。

改了页面的结构后，重新生成 App Clip 原生检查用的页面数据，并在 `clients/hinata_go` 跑 `test/native/run-prism-visit-check.sh`：

```sh
bun scripts/swift-page-fixtures.ts clients/hinata_go/test/native/fixtures/prism-page
```

数据由服务端真实的 `renderPage` 生成；检查会解码每一页，Swift 模型读不懂任何一个区块就失败。新增场景加在脚本里。通知截图数据的 `action: card` 必须搭配含卡片区块的 `cardsCapture` 页面，包括不显示文字、只刷新状态的 `COIN_UNKNOWN`。`display: none` 的通知不应断言其 body 出现在屏幕上。

## 接口

```
GET  /api/v1/devices/session/page?ticket=
POST /api/v1/devices/session/action   { ticket, operationId, action, payload?, location? }

GET  /api/v1/shops/:shopCode/player/page?view=shop|bill|redeem|history|wallet|bindings|options[&item=][&cursor=]
POST /api/v1/shops/:shopCode/player/action   { view?, operationId, action, payload?, location? }
```

读页面得到：

```jsonc
{
  "shop": "E2E 店", "shopCode": "e2e-shop", "heroUrl": null,
  "resource": "舞萌", "publicId": "SHHZ...",
  "billingActive": true,
  "offerPasskeySetup": true, // 有可用的东西时，刚登录的玩家可以先被引导添加 Passkey（仅网页使用）；待绑定平台身份或资格停用时为 false
  "blocks": [
    {
      "kind": "cards", "id": "cards", "enabled": true, "capture": true,
      "action": "card.swipe", "needsLocation": false,
      "title": "选择卡片", "loadingLabel": "正在加载卡片", "locatingLabel": "确认位置…",
      "swipingLabel": "正在登录…", "endingTemplate": "尾号 {digits}",
      "empty": {
        "text": "还没有可用卡片，请先添加卡片",
        "actions": [
          { "id": "capture", "label": "添加卡片", "action": "cards.capture" },
          { "id": "refresh", "label": "刷新", "action": "cards.reload" }
        ]
      },
      "loadError": {
        "title": "无法加载卡片",
        "actions": [{ "id": "refresh", "label": "刷新", "action": "cards.reload", "style": "primary" }]
      },
      "captureUi": {
        "title": "添加卡片", "addLabel": "添加卡片", "startingText": "正在连接机台…",
        "waitingText": "请把卡片放在「舞萌」的读卡器上", "cancelLabel": "取消", "doneLabel": "完成",
        "leftPageText": "离开页面后已取消添加，请重新添加",
        "outcomes": {
          "added": "已添加卡片",
          "taken": "这张卡已绑定到本店的其他玩家",
          "unsupported": "不支持这种卡片",
          "expired": "没有读到卡片"
        }
      }
    },
    {
      "kind": "button", "id": "coin", "label": "达到机台投币上限", "icon": "coin",
      "enabled": false, "action": "coin", "answerOnButton": true,
      "hideDuringCapture": true, "needsLocation": false
    }
  ]
}
```

操作的回答：

```jsonc
{
  "ok": true,            // false 表示被拒绝，原因在 notices 里
  "page": { /* 操作之后的整页 */ },
  "notices": [ /* 按 display 和 presentation 分类展示 */ ],
  "code": { "title": "开门密码", "value": "1234", "expiresAt": "...", "expiresLabel": "有效期至", "hint": "..." }, // 只有拿到门锁密码时才有
  "celebration": { "title": "结账成功", "subtitle": "计费已结束，离店前无需再做其他操作。", "effect": "checkout" }, // 结账成功等全屏动效
  "receipt": { /* 结账回执（如 checkout.confirm） */ }
}
```

页面模型同时支持可选的 `title`、`backLabel`（列表下钻详情返回文案；省略或为空时客户端仅显示返回图标）、`hidesBack`（到此为止的页面，如购买回执：账号面板不提供返回上一步，App Clip 同时禁用侧滑返回）、`footer`（吸底动作区，如结账按钮；网页扫码页同样固定在屏幕底部（内容不足一屏时也贴底，超过一屏时浮在内容上方）且本身透明，需要底色时由服务端放一个卡片 `section`；App Clip 按底栏实际高度给内容留出余量；表单校验与 `blocks` 通过 `allPageBlocks(page)` 一并收集）和 `accountMenu`（顶部账号菜单的「计费中」徽章、可见页签与退出文案；仅在带有店铺上下文的玩家页面展示：`/m` 扫码页包含「账单」页签，`/t/:shopCode` 店铺主页默认省略「账单」页签；玩家仍有进行中的会话时（即使店铺已无计费方案）照常下发全部页签，保证可以结账；若当前账号在需要绑定的店铺尚未完成平台身份绑定或资格被停用，`accountMenu` 返回空 `tabs: []` 且不返回 `billingBadge`，右上角菜单仅保留语言切换、退出登录等非店铺内容；非店铺页面 `/cards`、`/settings`、`/merchant`、`/admin`、`/m/expired` 同样只保留非店铺内容，不读取也不跨页缓存上次访问店铺；后续新增常规菜单项只需服务端下发新 `tabs` 条目与对应 `view` 页面，无需更新客户端）。

被拒绝（投币到上限、位置不对、冷却中、余额不足、无效兑换码）是正常回答，状态码 200，带上最新页面。只有页面答不了的才是错误：登录或票据失效（`notice.flow` 是 `signin` / `expired`），以及 5xx，包括设备连不上时的 502。

## 声明式 UI 原语（SDUI）

除了既有的业务专有块（`signin`、`binding`、`pricing`、`climate`、`table`/`mahjong`、`cards`、`consent`），协议提供一套通用的声明式布局、展示、表单与按钮组合原语。服务端可通过 `packages/server/src/resources/page-ui.ts` 导出的 `pageUi` 构造器在 `/session/page` 与 `/shops/:shopCode/player/page` 内任意拼装新画面，而无需新建客户端页面或路由。其中店铺账号面板的「身份」页只读展示已绑定身份（不附加刷新按钮），「钱包」页自动将充值余额（`paid`）与赠送余额（`free`）置顶并附带类型图标与着色标签胶囊，「选项」页签仅在店铺存在对玩家可见的选项（如店铺已启用隐私模式时的 `privacyMode`）时下发至 `accountMenu.tabs`（无可见选项时隐藏「选项」菜单入口，且 `view=options` 也不渲染 `privacyMode` 开关块）。

### 布局与展示块

- `bill`: `{ kind: "bill", id, mode: "live" | "settled", timeZone?, billingInputs?, preview?, settledAt?, balanceAfter?, labels }` — 账单展示块；实时计费默认下发 `billingInputs` 由浏览器 Web Worker / App Clip `PrismCheckoutEngine` 本地算价预览，服务端插件运行时不支持离线算价时退回下发 `preview`，已结账单直接带 `preview`、`settledAt` 与 `balanceAfter`。
- `list`: `{ kind: "list", id, items, timeZone?, emptyText?, emptyIcon?, moreLabel?, moreTarget? }` — 列表块（如结账记录）；列表项支持 `group`（连续同组名合并为带标题的轻卡片分组）、`titleMeta`（标题右侧浅灰补充，如停留时长）、`trailingStrikethrough`（右侧金额下方删除线原价）、`titleTimestamp` / `subtitleTimestamp`、`subtitlePrefix`（副标题前缀，对普通副标题与时间戳副标题都生效）、下钻跳转 `open: { view, item? }` 以及分页加载 `moreTarget: { view, cursor? }`（网页端与 App Clip 均按 `MAX_PAGE_DEPTH` 递归合并 `section`/`row` 内的分页列表）。其中「记录」页按门店时区的结账日（`settledAt`）以轻卡片分组，并在副标题展示结算方式、多段项数与（跨分钟时）实际结账时刻。
- `section`: `{ kind: "section", id, title?, subtitle?, style?: "card" | "plain" | "item" | "tile", blocks: PageBlock[] }` — 纵向容器；`style: "card"` 渲染圆角面板；`style: "item"` 是一个条目的文字（如商品名与价格），标题更小、各部分紧排；`style: "tile"` 是网格里的一张小卡片：上面是条目的文字（标题与副标题），子块（如数量控件）贴着卡片底部靠末端排列；直接放在页面上时用卡片底色，在 Sheet 或其他卡片里用浅层填充色；`titleSize: "large"` 让 `title` 成为当前画面的大标题（如购物车）。`section` 没有子块时只画标题与副标题。页脚里的 `card` 分区浮在滚动内容上，App Clip 用系统液态玻璃画它（下面的内容被模糊透出；iOS 26 以下用系统毛玻璃材质）。嵌套在 `card` 分区或 Sheet 弹窗内的输入框与内层卡片控件（含网页与 App Clip）会自动切换为浅层嵌入式填充色并保持分组标题左对齐，确保与外层卡片形成清晰边界。
- `row`: `{ kind: "row", id, layout?, blocks: PageBlock[] }` — 横向排列容器。不带 `layout` 时子块等宽（窄屏 Web 自动换行，iOS 使用 `HStack`）。带 `layout` 时不换行、垂直居中：`trailing` 让最后一个子块只占自身宽度、其余子块分剩下的宽度（如「商品信息 + 数量控件」「合计 + 主按钮」）；`inline` 让每个子块都只占自身宽度并紧挨着（如两个按钮夹一个数字）；`grid` 是等宽等高的两列，窄屏也不换行，只有一个子块时仍只占一列（超过两个子块时服务端分成多行下发）。`layout` 只管摆放：子块长什么样由各自的 `style` 决定，客户端不按所在位置改样式。`row` 还可带 `swipe`（见下文「左滑动作」）。
- `kv`: `{ kind: "kv", id, items: Array<{ id?, label, value, tone?: "default" | "muted" | "accent" | "success" | "warning" | "error" | "purple", icon?: "wallet" | "gift" | "coins" | "coupon" | "pass" | "ticket" | "asset", badge?: string, badgeTone?: PageTone }> }` — 键值对列表（身份、钱包资产、状态摘要）；携带 `icon` 或 `badge` 时渲染左图标与标签胶囊。
- `banner`: `{ kind: "banner", id, title?, body, level?: "info" | "success" | "warning" | "error" }` — 带图标的提示横幅。
- `divider`: `{ kind: "divider", id }` — 分割线。
- `image`: `{ kind: "image", id, url, alt?, aspectRatio? }` — 图片展示（客户端仅允许站内 `/...` 相对路径（非 `//`）、`https://` 或同源 `http://`；拒绝 `javascript:`、`data:`、`file:` 与跨源 `http://`）。
- `text`: `{ kind: "text", id, text, style?: "heading" | "body" | "caption" | "status" | "count", level?: "error" | "muted", icon?, detail? }` — 文本块；省略 `style` 时保持居中副标题外观，`body`/`caption` 为左对齐正文与小字说明，`count` 是原地变化的数字（居中、加粗、等宽数字，至少 28pt 宽）。`style: "status"` 表示整页只剩一个状态、没有其他可做的事（服务端用 `pageUi.status(id, icon, text, { detail?, level? })` 构造）：居中画图标、以 `text` 为标题、`detail` 为下方浅色说明，`level: "error"` 时图标为红色，`muted` 时标题缩小变浅（用于账号面板的空状态）。`icon` 取值 `blocked`（资格停用）、`waiting`（等待机台连接）、`scan`（请碰 NFC / 扫码）、`empty`（没有可操作的设备）、`unavailable`（暂时无法使用）、`receipt` / `wallet` / `identity` / `options`（账单、钱包、身份、选项的空状态）；网页用 lucide 图标、App Clip 用 `ContentUnavailableView` 与 SF Symbols，样式与客户端本地的「本次会话已失效」「无法进入机台会话」页一致。旧版客户端不认识 `status` 时按默认样式只显示 `text` 一行，不会空白。

### 表单输入块

- `input`: `{ kind: "input", id, name?, label?, placeholder?, inputType?: "text" | "number", defaultValue?, required?, maxLength?, helperText?, enabled? }` — 文本或数字输入；提交值始终为 `string` 以保留前导零，`inputType: "number"` 切换数字键盘。
- `select`: `{ kind: "select", id, name?, label?, style?: "list" | "segmented", options: Array<{ value, label, detail?, disabled? }>, defaultValue?, required?, enabled? }` — 单选列表或分段选择器。
- `toggle`: `{ kind: "toggle", id, name?, label, description?, defaultValue?, required?, enabled? }` — 开关控件。

- `upload`: `{ kind: "upload", id, name?, uploadUrl?, processingLabel?, label, hint?, required?, enabled?, maxFiles, maxBytes, addLabel, previewLabel, removeLabel, closeLabel, errors: { unsupported, tooLarge, unreadable, tooMany } }` — 图片字段，最多 `maxFiles` 张。值和提交值总是按选择顺序排列的数组；指定 `uploadUrl` 时元素是上传成功返回的键，未指定时是 `image/png`、`image/jpeg` 或 `image/webp` 的 data URL；每张原图超过 `maxBytes`（或 App Clip 上是 HEIC）时客户端先缩小并转成 JPEG，仍超过才显示 `tooLarge`。手机截图是竖的，所以两端都画成一排 4 个 9:16 的竖版缩略图，后面是添加格（满了就不显示）；点缩略图看大图，右上角移除。超过 `maxFiles` 时只收前几张并显示 `tooMany`，内容完全相同的图片只收一次。网页支持多选和拖入，App Clip 用系统照片选择器 `PhotosPicker`。`required` 时一张都没有按钮保持禁用。每个 `id` 各自保存，换一个字段不会带走已选图片。

### 页签、复制与外链

- `segments`: `{ kind: "segments", id, selected, items: Array<{ id, label, blocks: PageBlock[], footer?: PageBlock[] }> }` — 页签。**各页签的内容随页面一起下发**，点选只在客户端换内容，不请求服务器。控件下面画选中项的 `blocks`，选中项的 `footer` 接在页面自己的 `footer` 后面。选中项像表单值一样由客户端保存（重读、下钻返回都保留；选中的项消失时回到 `selected`）。
- `segments` 的 `style: "screens"`：不画页签控件，各项是同一页面里的几屏，由带 `set` 的按钮在本地切换（如选购页与购物车页），不请求服务器。切换带过渡动画：第一屏从起始侧进出，之后的屏从末端进出；此时如果这一屏的开头已经滚出视口，滚回它的开头。**两屏页脚里 `id` 相同的块是同一个东西**：同一个 `id` 的 `card` 分区是同一条底栏，内容变化时从原高度连续长高或缩短，不是撤掉旧栏再放新栏。网页端对这张卡片做高度过渡、新内容淡入，减弱动态效果时不动；App Clip 的液态玻璃卡片随之变形，栏里 `id` 相同的 `tally` 与 `button` 从原来的位置和大小移到新的位置和大小（如小胶囊按钮拉成整宽按钮）。底栏从无到有时自下方升起。服务端靠给两屏的底栏、合计和按钮用同样的 `id` 来决定这件事，客户端不按内容猜。旧版 App Clip 不认识 `screens`，会把各屏画成带页签的 `segments`；它读不了字符串形式的 `set.value`，换屏按钮会被跳过，改用页签换屏，兑换照常。过渡动画要更新后才有。
### 在客户端计数：`stepper`、`tally` 与条件显示

改数量、切页签、在选购页与购物车页之间来回都不需要服务器知道，客户端用这几个通用组件自己完成；只有进入需要服务器数据的下一步（结算、兑换）时才发请求。

- `stepper`: `{ kind: "stepper", id, name?, value, max, addLabel, removeLabel, amounts?: Array<{ unit, value }> }` — 客户端保存的数量：圆形「＋」在非零时变成「− 数量 ＋」，到 `max` 时加号禁用。`value` 是初始值，客户端已经为这个 `id` 保存了数量时以自己的为准（超过 `max` 会压回去）。同一个 `id` 出现多次（如一个商品列在两个页签里）就是同一个数量。按钮的 `collect` 会把数量以 `name ?? id` 发出，零也照发。`amounts` 是每一件给某个单位加多少（整数最小单位）。
- `tally`: `{ kind: "tally", id, units: Array<{ id, template, scale, decimals? }>, separator, emptyTitle, subtitle? }` — 页面上所有 `stepper` 的合计，画法同 `style: "item"` 的分区。标题按 `units` 顺序拼接：每个单位把各数量乘单价求和，除以 `scale` 填进 `template` 的 `{amount}`（给了 `decimals` 就固定小数位，否则去掉末尾的零），和为零的单位省略，全部为零时显示 `emptyTitle`。`subtitle` 里的 `{count}` 是总件数。每个 `id` 只算一次。
- `section.when`: `{ any: string[] }` 或 `{ none: string[] }` — 列出的数量里有任一非零（或全部为零）时才显示整个分区。页脚里的分区全部被隐藏时视为没有页脚。
- `button.set`: `{ field, value }` — 在本地改客户端为 `field` 保存的值，不发请求，此时 `action` 固定为 `page.set`。数字设置某个 `stepper`（如左滑删除一行）；字符串选中某个 `segments` 的一项（如「去结算」「继续选购」换屏）。
- `button.confirm.tally`: 某个 `tally` 的 `id`；确认弹窗 `body` 里的 `{total}` 换成它当前的合计。
- 带 `open` 的按钮同时带 `collect` 时，收集到的数量作为目标的 `values` 随读取发给服务端（`GET .../player/page?...&values=<JSON>`），服务端据此生成下一页。

两端共用同一组规则：网页在 `page-protocol` 的 `quantities.ts`（`shownFooter`、`tallyOf`、`isShown`、`pickedTab`），App Clip 在 `PrismPageForm.swift`。数量只保存在客户端的页面状态里：账号面板内下钻、返回会保留，关掉面板或刷新网页后清空。

- `copy`: `{ kind: "copy", id, title?, text, copyLabel, copiedLabel }` — 可复制的文本。
- `links`: `{ kind: "links", id, title?, items: Array<{ id, label, url }> }` — 打开平台之外的网页；客户端只打开 `http(s)` 地址。
- `list` 的 `layout: "grid"` 把列表项画成两列卡片（`trailing` 在标题下方），分组和下钻规则不变；不认识 `layout` 的旧客户端按行显示。
- `status` 的 `icon` 另有 `success`（绿色对勾）。账号面板里 `status` 下面还有别的组件时（如充值回执），网页端收起它的上下留白，让它只当页头。

### 左滑动作（`row.swipe`）

`swipe` 是一个 `button`，作用于整行（如删除），平时看不见，把行向起始方向滑动才露出；按钮的图标、文字和颜色来自它的 `icon`、`label`、`style`。手感由两端按同一组数值实现（网页 `page-blocks/swipe.ts`，App Clip `PrismSwipe`）：

- 拉到 88pt 以内跟手；超过后只走手指一半的距离（阻力）；反方向最多让出 14pt。
- 拉过「行宽的 60%」与 168pt 中较大者时进入待执行状态：按钮跟上手指铺开、图标移到靠内一侧（App Clip 同时震动一下），松手即执行，因此 `swipe` 不支持 `confirm`。快速轻扫只展开，不执行。
- 没到阈值就松手：超过 44pt 停在展开状态，否则弹回。展开时点行内容只收起；同时只有一行展开。
- 只在横向拖动时接手，纵向照常滚动页面；从行内按钮上开始左滑不会触发那个按钮。
- 执行后等服务端回答：行被删掉就消失，否则弹回。按钮藏在行后面、旁边没处放提示，所以要带 `answerAsToast`；服务端的 `pageUi.row` 会给传入的 `swipe` 自动带上。
- 键盘与读屏：网页端聚焦隐藏的按钮会展开该行；App Clip 提供同名的无障碍自定义操作。

旧版客户端忽略 `swipe`，只画行本身，所以它不能是完成某件事的唯一途径。

### `button` 扩展能力

- `open?: PageTarget`: 按下后像点列表项一样下钻打开这一页（带返回），不向服务端发送动作；此时 `action` 固定为 `page.open`。只在账号面板里有效。同时带 `collect` 时数量随目标发出（见下文「在客户端计数」）。
- `size`: `compact` 是只占自身宽度的小胶囊按钮（如底部栏末端的操作）；`icon` 是 36pt 圆形、44pt 点按区域的图标按钮，只画 `icon`，`label` 作为无障碍名称（没有可识别的图标时按小胶囊画出文字）。小按钮只在 `enabled: false` 或表单条件不满足时变淡，其他操作进行中虽不可点但不变色。`size` 只决定外观，提示显示在哪里看 `answerAsToast`。
- `answerAsToast?: boolean`: 这个按钮的回答（包括拦下它的错误）显示为 toast，不贴在按钮旁边，用于旁边放不下提示的按钮；`page`、`field` 提示仍在各自位置。客户端不按尺寸或位置推断，需要时由服务端写明。
- `icon`: 支持语义图标 `coin` | `power` | `door` | `plus` | `refresh` | `game` | `check` | `lock` | `info` | `warning` | `close` | `arrow-right` | `minus` | `trash` | `back`（返回，按各平台的返回箭头画）。
- `style`: `"primary"` | `"destructive"`（危险/取消动作样式）| `"capsule"`（按标签宽度居中的小胶囊，用于页面不鼓励的次要操作；网页与 App Clip 各用本平台的材质绘制）。
- `menu?: { title, field, selected?, options: Array<{ value, label, detail?, disabled?, confirm? }> }`: 按下后列出选项，按钮带上下箭头；它只决定按下后做什么，长什么样仍由 `style` 决定。网页用 `PlayerDialog` 底部弹层列出，App Clip 用系统 `Menu`，`selected` 打勾，选它不做任何事。选其他项时弹该项的 `confirm`（没有则用按钮的 `confirm`，都没有则直接发送），所选值以 `field` 为键放进 `payload`（静态 `payload` 仍覆盖它）。不认识 `menu` 的旧客户端会画成普通按钮且不带所选值，服务端须拒绝缺少该值的请求。扫码页的游戏切换是 `style: "capsule"` 加 `menu` 的按钮，作为 `blocks` 的最后一块下发（`docs/identity-groups.md`）。
- `collect?: string[]`: 声明提交时需要校验并采集的表单块 `id` 列表（支持 `input`、`select`、`toggle`、`consent`）。
- `confirm?: { title, body, confirmLabel, cancelLabel, destructive? }`: 点击后先弹出原生确认弹窗（Web 使用 `PlayerDialog`，iOS 使用 `.alert`），用户确认后才发送 `/session/action`。

### `pageUi` 用法示例

```ts
import { pageUi } from "../resources/page-ui.js";

const blocks = [
  pageUi.banner("tips", "请确认时段后提交", { level: "info" }),
  pageUi.section("booking", [
    pageUi.kv("info", [{ label: "当前状态", value: "可预约", tone: "success" }]),
    pageUi.select("slot", [
      { value: "14:00", label: "14:00 - 15:00", detail: "余 2 位" },
    ], { name: "slot", label: "时段", required: true }),
    pageUi.input("remark", { name: "remark", label: "备注", maxLength: 30 }),
    pageUi.button("submit", "确认预约", "booking.create", {
      icon: "check",
      style: "primary",
      collect: ["slot", "remark"],
      confirm: { title: "确认预约", body: "提交后将锁定名额", confirmLabel: "确认", cancelLabel: "取消" },
    }),
  ], { title: "预约", style: "card" }),
];
```

## App Clip 的液态玻璃

控件和浮层用系统液态玻璃，不手工画底色（`Page/ClipComponents.swift` 的 `clipGlass`，整宽按钮用 `clipActionStyle`）：页脚浮动卡片、`compact` 与 `icon` 小按钮、加减器、收款码切换胶囊、凭证的添加格与移除按钮、左滑露出的操作按钮。主要操作用着色玻璃。网格里的商品卡片等内容层不加玻璃。iOS 26 以下退回着色实底或毛玻璃材质。玻璃带阴影和高光，不要把控件放进会按矩形裁掉它的容器（左滑行只裁左右两侧；收款码胶囊放得下时不套滚动视图）。

## App Clip 的分段控件

`segments`、`select` 的 `style: "segmented"`、空调卡片的模式与风速共用一个组件（`ClipSegmentedControl`，在 `Page/ClipComponents.swift`），页面协议不区分画法：

- 纯文字且不超过 4 项（空调卡片为 6 项）时是系统分段控件 `UISegmentedControl`，iOS 26 起为液态玻璃：选中项滑动切换，可按住拖动。用它而不是分段 `Picker`，是因为后者不能单独禁用某一项（`select` 的 `disabled` 选项）。
- 带图标（空调模式）或项数更多时自绘：一个玻璃胶囊在整排文字后面滑动。图标款等宽排列、可按住拖动；项数超限时改为横向滚动，选中项滚到中间，滚动版靠点按选择。
- iOS 26 以下，自绘胶囊是白色实底。

## 客户端的约定

- 不认识的 `kind`、图标名、子动作（如 `cards` 动作、`signin.methods[].provider`）直接跳过，这样新增块或交互不会弄坏旧版本。
- 容器递归深度上限为 8 层（`MAX_PAGE_DEPTH = 8`），客户端在遍历与渲染时均强制截断，避免深层嵌套导致异常。
- 所有块的可见文案、按钮标签、状态提示、操作动作与列表顺序均由服务端随页面下发（按请求 `Accept-Language` 翻译）：
  - `signin` 下发 `methods`（`provider`: `munet` / `passkey`、标签、加载中文案及 Passkey 不可用提示）。
  - `binding` 下发标题、过期标签、复制/已复制/重试文案；引导文字与指令由 `POST /api/v1/shops/:code/platform-binding` 返回的 `lines`（即店铺配置的「绑定提示」）给出。无论新玩家首次绑定还是已绑定过其他平台的玩家按店铺必绑规则补齐目标平台，均复用标准 `binding` 页面，不区分新老玩家分支；仅在多平台「全部必绑（`all`）」模式下，`binding` 块 `id` 为 `binding:<缺少平台列表>`，每绑定完一个平台后页面刷新时网页端会自动重挂载该区块以申请下一枚单次绑定码（已发布的 App Clip 在当前绑定码未过期前按现有逻辑缓存，提示玩家等新码或刷新后继续）。
  - `pricing` 下发 `labels`（标题、跨方案封顶、确认后结束、新增/保留标签、单次收取、不计费/未覆盖/不封顶/封顶文案与列表分隔符）。
  - `climate` 下发标题、状态文案（含 `roomText`、`currentModeLabel`）、按钮标签、可选 `modes`（含语义图标 `cool`/`heat`/`dry`/`fan`/`auto`）、`fanModes` 及动作名 `actions`。
  - `button` 支持 `hideDuringCapture`（添加卡片期间隐藏，例如投币按钮）和 `wait`（`{ ms, timeoutMessage }`，如开机按钮等待设备回报并在超时后提示）。
  - `table` 下发标题、状态、容量、空位标签、`mineLabel` 和座位列表（客户端同时兼容旧名 `mahjong`）。
- 客户端不为页面区块保留备用文案或备用判断：协议里的必填字段缺失时，该区块按看不懂处理、整块跳过。所以给区块新增必填字段时，**服务端必须先于 App Clip 发布，且不能回滚到不下发该字段的版本**。旧版 App Clip 忽略新字段，可以直接连新服务端。网页和服务端一起部署。
- 只用于补充说明的字段读不懂时不能连累整块：`pricing.changes` 读不懂时照常显示计费规则（只是没有新增/保留/结束标记）；`climate.state` 读不懂时按状态未知显示开、关按钮。
- 用 `id` 对应前后两次读到的块：在场的同意框与表单控件（`input`、`select`、`toggle`、`consent`）保留玩家当前输入，新出现的表单按 `defaultValue` 初始化，已离开页面的字段 `id` 自动清理（再次回到该步骤时重新开始）；转圈与等待状态也按 `id` 保持在客户端。
- 校验与提交规则：
  - 按钮有 `requires` 时，对应的块同意之后才能按；`collect` 中的必填项（`consent` 须勾选，`input` `required` 须非空，`select` `required` 须选中可用项，`toggle` `required` 须开启）未满足时按钮保持禁用。禁用态主按钮在网页端与 App Clip 端统一采用中性灰底与弱化灰字表现（不保留高饱和强调色）。
  - 当页面中仅有唯一一个按钮在 `collect` 中收集某个 `input` 块且满足提交条件时，输入框回车 / 键盘提交等同点按该按钮：带 `confirm` 时弹出确认框（网页与 App Clip 一致）。
  - 发送 `payload` 的合并优先级为：先按 `field.name ?? field.id` 写入 `collect` 收集的值，再用静态 `button.payload` 覆盖，若存在 `requires` 则再写入 `consent: true`（防止用户输入覆盖服务端签名字段）。
- 操作提示由 `display` 与可选的 `presentation` 分流。系统弹窗用于关键后果、权限和停止重复操作；状态说明常驻；输入反馈留在字段附近；投币和卡片结果留在控件；其他结果通过顶部 Toast 短暂显示。Toast 和投币反馈成功 3 秒、普通 4 秒、错误 5 秒，投币反馈期间禁用。iOS Toast 位于当前页面或弹层顶部，位于 App Clip 系统提示下方，直接覆盖仍可见的顶部控件。
- 动作返回 `celebration`（如 `checkout.confirm`）时，客户端锁定页面控件并保留动画前的当前页面状态直到成功动效覆盖完成（不提前闪现结账后账单，也不会触发多余的重读闪白），并在动画结束后脱离动效生命周期执行店铺页切换与刷新。
- 店铺主页 `view=shop`：需要绑定但尚未绑定的玩家若仍在计费，页面先下发 `binding` 块、其下为只读账单，不下发结账按钮（绑定完成后才能结账）；资格被停用的玩家收到带店铺卡片的停用说明页（`disabled` 文本块，与 `/m` 一致），而不是 403。
- 账号面板的页脚只有在页面含 `bill` 块时才浮在滚动内容上（账单的结账按钮）。其他页脚（确认购买、回执）网页端排在内容下方；App Clip 仍是浮动底栏，所以这类页面一出现就把面板展开到大高度，避免半屏时按钮盖住内容。
- 账号面板内的下钻（如「记录」→ 账单详情）返回时恢复离开前的页面（已加载的分页与滚动位置），不重新请求第 1 页；「加载更多」失败时错误显示在该列表的按钮下方。
- `bill` 块本地估算失败时，「重试」会重新读取页面以获取新的 `billingInputs`，而不是用同一份输入重算。
- 动作的 `operationId` 在收到回答前跨刷新保留（网页存 `sessionStorage`，App Clip 存 `UserDefaults`），同一动作无论在哪个视图按下都复用同一个 id，刷新或重开后重试不会重复执行。区分动作用的是动作名和 `payload`；超过 512 字符（带图片）时只存摘要。带图片的动作单次请求超时放宽到 120 秒。
- 账号面板（Sheet）不再渲染「绑定身份」引导：直接访问账号面板视图但尚未完成平台身份绑定时返回 `403 PLATFORM_BINDING_REQUIRED`（`flow: "refresh"`），客户端关闭面板并刷新宿主页面（`/t/:shopCode` 与 `/m` 扫码页都会重读）；打开 `bill` 视图时同步将最新 `billingActive` 状态回写给宿主页面。
- 客户端完全遵循服务端在各个按钮与区块上下发的 `needsLocation`（为 `true` 时才采集并附带 `location`），不自行读取店铺级位置开关。服务端按操作类型独立判断是否校验（入场与门禁看 `checkin_geo`，离场结账看 `checkout_geo`，其余资源操作看 `machine_geo`，单个资源的覆盖设置优先生效），并按「资源限定在线信标 → 全店在线信标池 → 店铺 GPS 围栏」自动选择定位方式；IoT 信标上下线时自动推送 `shop` 刷新页面。
- `code` 显示在按钮上方直到过期，它只存在于这次回答里，重读页面不会再给。`againLabel` 在此期间替换按钮文字。
- 卡片不在页面里：`cards` 块只标明位置并下发卡片区域的全部文案、加载/空态/失败动作（`cards.capture` 与 `cards.reload`）以及读卡窗口文案 `captureUi`；卡片本身在打开页面和添加卡片之后单独读。没有可用卡片时按服务器下发的动作渲染按钮（直连机台下发「添加卡片」与「刷新」，其余只下发「刷新」），绝不跳往 `/cards`。
- 卡片读取失败时，页面只显示 `loadError` 的标题、错误原因和它的动作（服务端只下发一个主按钮样式的「刷新」）：卡片标题与加号、投币、门禁、空调等其他区块全部不显示，刷新成功后恢复整页。店铺卡片、账户菜单这类页面外的内容不受影响。

## 推送

页面连 `GET /session/ws?ticket=&v=2`，只会收到一种消息：

```jsonc
{ "method": "event.pageChanged", "params": { "reason": "billing" } }
```

它不带内容，收到后重新读页面。`reason` 只用来排查问题，客户端不要按它做判断。连上时 Hub 什么也不发、什么也不读。重连之后页面自己读一次，第一次连上时如果页面刚读过就不用再读。保活还是纯文本 `ping` / `pong`。

WebSocket 不保证送达，所以页面在回到前台时、以及可见期间每 60 秒也会读一次。

| 范围 | 什么时候发 | reason |
| --- | --- | --- |
| 玩家 | 入场、结账、停用，以及其他写这个玩家的店铺接口；Bot 命令 | `billing` |
| 玩家 | 上下麻将桌，同时通知所有麻将桌的页面 | `seat` |
| 用户 | 绑定平台身份成功 | `binding` |
| 设备 | 机台到达或离开投币上限，包括 IO 掉线 | `coin` |
| 设备 | 直连 IO 连上或断开，页面在「等待机台连接」和刷卡、投币之间切换 | `link` |
| 设备 | 电源、空调状态变化 | `device` |
| 设备 | 启动器上线、离线、换游戏、进出维护模式 | `link` / `device` |
| 全店 | 改资源、资源组、定价方案、店铺设置 | `shop` |

不发的情况：单纯投币且没有跨过上限（币数不在页面上）、账单金额变化、时间流逝。

玩家自己操作时，推送可能和操作的回答一起到，页面会多读一次。这种情况很少，所以没有特别处理。

发通知都走 `shop-hub-client.ts` 的 `pagesChanged`。Hub 只负责转发，不计算页面。

添加卡片不走这条路，也不轮询。读卡器读到卡时，平台只把卡暂存起来，给等待中的玩家在这台机器上的页面发 `event.cardRead`，其他页面都收不到。客户端收到后调 `GET /session/cards/capture/:id`，这时才真正绑定。页面关了就没人来取，卡在窗口过期后丢弃。页面一旦切到后台，客户端就结束等待、不再来取，所以别人这时刷的卡不会绑定。客户端另外只在重连后和窗口结束时各问一次。账号卡片页（`/cards`）已关闭手动输入卡号添加入口，仅保留卡片列表管理与 MuNET 同步，并引导用户去 MuNET 添加卡片或在店铺内使用读卡器添加卡片。

已知的延迟：商户改投币上限后，机台保存的「是否到上限」要等下一次币数变化或连接变化才更新。IO 进程没来得及断开连接就没了的话，平台要等心跳超时（150 秒）才知道它掉线，这段时间页面还会显示刷卡和投币。

旧客户端不带 `v=2`，仍然收到原来的 `hello` / `state` / `refresh`，不受影响。

## 操作怎么执行

`/session/action` 把扫码页操作转成一次内部请求，交给原来的路由；`/shops/:shopCode/player/action` 也同样把店铺页与账号面板的操作转给原来的玩家计费与兑换路由：

| action | 路由 |
| --- | --- |
| `entry` | `POST /api/v1/shops/:code/player/session/start` |
| `card.swipe` | `POST /api/v1/machines/login` |
| `checkout.confirm` | `POST /api/v1/shops/:code/player/checkout/confirm` |
| `redeem.submit` | `POST /api/v1/shops/:code/player/redeem` |
| `shop.catalog` / `shop.checkout` | 小卖铺：兑换结果页回到选购页；兑换，`payload` 带 `qty:<商品编号>` 数量与 `quote`（`/session/action`） |
| `gift.purchase` | `POST /api/v1/shops/:code/player/self-service-gifts`（被拒绝时返回结算页） |
| `sheet.close` | 认识它的客户端不发请求，自己关闭账号面板；旧客户端发来时平台回答重新读取的当前视图 |
| `page.refresh` | 重新读取当前 `view` |
| `game.switch`、`game.text`、`game.key` 等其他扫码操作 | `POST /api/v1/devices/session/actions` |

这样挂在旧路由上的东西都不会漏：`operationId` 防重复、限流、实时活动、闲置倒计时、位置校验。玩家能做什么也和直接调旧路由完全一样。

所有操作用同一个 `operationId` 重发都是安全的，只会执行一次并拿到第一次的回答。还在执行时重发，`notices` 里是 `OPERATION_PENDING`，隔一会儿再问。旧客户端刷卡不带 `operationId`，行为不变。

## 开销

测试数据下，确认页 16 次查询（含首次有效访问写入 `resource.visited`），同票据再次读取的可操作页 13 次（`test/resource-page.test.ts` 里有上限）。比 `/session/state` 多的是 IO 是否在线、投币上限和「有没有在计费」，省下的是客户端原本要单独请求的 `/player/me`；同时把店铺是否计费并入同一条 SQL 查询以生成 `accountMenu`。

设备没有 Home Assistant 连接在线时，读页面会当场问 Home Assistant，每项最多等 3 秒。问不到就当状态未知，不挡玩家操作。

## 旧接口

`/session/state`、`/session/bootstrap`、`/session/device`、`/session/actions` 与旧 `/shops/:shopCode/player/*`（`me`、`billing-inputs`、`assets`、`checkouts/*`、`checkout/*`、`redeem`）全部保留，已发布的 App Clip 继续用它们。

## 服务端提示与两端截图检查

页面通过 `clientNotices` 预下发定位、网络和结果不确定等客户端故障的完整提示，按钮 `wait.notice` 下发超时提示。`durationMs` 决定常规展示时长，`controlDurationMs` 决定按钮反馈及禁用时间。明确的 `presentation` 优先于按钮的默认展示位置。首屏尚未取得页面、以及旧服务端缺少新字段时，客户端保留兼容兜底。

充值面板在原生端另有一个连真实本地服务器的 UI 测试（`hinata_go` 的 `test/native/scan-preview`，`testLiveRecharge`）：走完加购、结算、系统相册选凭证、提交、回执和钱包，再用兑换码兑换一次走到同一张回执，逐步截图，并检查面板展开高度、页脚是否遮挡内容、回执不能返回。兑换码经 `PRISM_PREVIEW_REDEEM_CODE` 传入，它应发放与「50 元余额」相同的内容。它需要 `PRISM_API_ORIGIN`、`PRISM_PREVIEW_SESSION`、`PRISM_PREVIEW_LINK`、`PRISM_PREVIEW_WAIT_FOR`（店铺名）和 `PRISM_PREVIEW_RECHARGE=1`（经 `xcodebuild` 时都加 `TEST_RUNNER_` 前缀），店铺须配置收款码、上架「50 元余额」和「100 元余额」，模拟器相册里最新的一张是测试凭证；缺少 `PRISM_PREVIEW_RECHARGE` 时跳过。

Web 与 iOS 共用服务端生成的截图清单，覆盖玩家适用的目录提示和读卡、页面状态。截图通过实际渲染器展示合成数据。Web Toast 支持向上、向左和向右拖动关闭，向下保留；iOS 使用对应的原生拖动手势。离开页面会取消读卡并使用服务端下发的离开提示。

服务端仍确认操作处理中时，两端保留操作 ID，静默等待后续查询结果。写操作断网且结果无法确认时，使用预下发的静默处理指令，自动读取状态。


## 提示审查后的交互约定

提示的 `presentation=page` 替换当前操作区及页脚，用于账号、资格、资源不可用和设备连接失败，并按服务端动作提供刷新。计费配置的具体诊断只供后台排查，玩家统一看到暂时无法开始计费及联系店员。

字段校验通过 `fieldId` 指向输入或同意项，紧贴字段显示，编辑后清除。兑换的无效、过期、失效、未生效、领完或已领取等业务结果统一用 Alert；兑换码格式不合法同样使用简短的无效提示，其他字段校验留在字段。

Alert 动作支持 `refresh` 和 `settings`。iOS 的设置动作打开系统应用设置；Web 无法通用地打开浏览器权限设置，保留关闭按钮并按提示在浏览器设置中授权。结果未确认时自动读取状态，不要求玩家确认或重新提交原操作。场次已结束等响应刷新页面状态，免费资源直接刷新，不保留错误。

正常取消读卡和等待超时使用中性提示，读到不支持或属于其他玩家的卡片仍显示错误。Toast 保留顶部覆盖与三向划走，宽度覆盖顶部控件，避免底下文字露出半截。截图清单排除员工创建兑换码等专属校验，兑换结果、入场确认和计费错误使用各自真实页面结构。

## 玩家只看操作结果

玩家端不展示兑换码长度、空格等接口约束，格式不合法统一返回“兑换码无效”的 Alert；空输入继续由表单阻止提交。操作处理中和结果待确认的内部提示使用 `display=none`，不弹窗、不附加卡片行说明，也不要求玩家检查到账、防止重复或手动刷新确认。重试过程只保留加载指示，不额外展示“网络较慢，正在重试”。连接异常后的状态由客户端自动读取；操作 ID、重试和服务端防重复机制保持不变。成功和明确失败仍显示简短结果。

### 商店转账凭证智能审核

店主在「店铺设置 → 大模型」配置店铺共用的多模态模型 HTTPS 接口地址（填写服务商根地址或 `/v1` 路径即可，服务端自动规范化并拼接 `/chat/completions` 与 `/models`，兼容完整 completions 地址）、模型名称、API Key、上下文窗口（`contextWindow`，默认 `262144` 即 256K，范围 `1024`–`2097152`，提供 `32K`/`64K`/`128K`/`256K`/`1M` 快捷档位）和最大输出 Token（`maxTokens`，默认 `32768` 即 32K，范围 `256`–`262144`，且不得超过上下文窗口，提供 `8K`/`16K`/`32K`/`64K`/`128K` 快捷档位），并支持直接获取服务商模型列表进行选择及一键快速测试连接；在线商店管理凭证审核开关、收款方关键词和凭证识别测试。密钥只在服务端保存，读取配置不返回密钥；编辑时密钥留空保留原值（更换接口域名时须重新填写密钥），关闭审核不删除共用连接，移除连接需在设置中确认移除。模型须支持 `messages` 中的 `image_url` 数据 URL 和纯 JSON 文本输出。图片会发送给该服务商。

支付时间按**店铺时区**解析，与服务端当前时间比较。店铺时区取自店铺资料（`store.profile.timeZone`，默认随店铺位置自动设置，店主可在「位置校验」手动指定，缺省 `Asia/Shanghai`）。购买接口不接收客户端的时区或时间，也不需要 GPS 或定位权限：谁能指定时区，谁就能让旧付款看起来像刚付的。代价是支付截图按其他时区显示时间的玩家（例如身在异地、手机时区与店铺不同）会因时间不符被拒，需联系 staff。

模型提取人民币分金额、微信/支付宝平台、完整订单号、完整支付日期与时间（`YYYY-MM-DDTHH:mm:ss`）。玩家必须上传同时清晰展示这些信息的支付详情截图；支付时间优先读取支付/付款/转账时间（同时存在创建时间与支付时间时不能用创建时间替代；若明确显示交易/支付成功且页面仅提供创建时间这一唯一时间字段，如支付宝转账账单，可读取该时间），不能猜日期或从订单号推断。支付时间按截图显示的时间、以店铺时区解析，截图未显示秒时可补 `00`。不读取、不要求手机状态栏时间，系统隐藏或抹掉状态栏不影响审核。

模型同时核对订单号与支付时间是否匹配，返回 `orderNumberTime: "match" | "mismatch" | "none"`，且服务端也会按平台规则直接提取订单号内嵌的北京时间（`Asia/Shanghai`）下单日期做硬校验：支付宝订单号取开头 8 位 `YYYYMMDD`，微信支付订单号取第 11–18 位 `YYYYMMDD`。服务端先将店铺时区的支付时间换算为北京时间再比对，仅允许同一天或跨午夜短时支付（订单号为前一天且北京支付时间在凌晨 `01:00` 之前）；次日白天/下午支付、相差两天及以上或订单号日期晚于支付日期一律拒绝。认不出日期格式时回退到模型的 `orderNumberTime` 判断；模型漏填仍按信息不完整处理。这项核对不改变 `paymentTime`，它仍只取截图上显示的时间。

提示词将 SynthID 检测前置为第一步，要求模型保持推理简短并在具备可实际调用的 SynthID 检测能力时（例如接口背后接的是带该工具的网页版反代）必须先执行检测再输出 JSON，返回 `synthid: "detected" | "not_detected" | "unavailable"`。只有 `detected` 拒绝发货；没有能力、调用失败、漏填或填了其他值都按 `unavailable` 放行。服务端无法核实模型是否真的调用过工具，`not_detected` 不能证明图片不是生成的。为兼容思考型模型（其 `reasoning_content` 与正文共用输出上限），凭证审核与快速连通测试均使用店铺配置的 `maxTokens`（缺省为 `32768`，范围 `256`–`262144`，受店铺配置的 `contextWindow` 上限约束，缺省为 `262144`）；模型可能先调用工具或推理再回答，因此单张凭证的模型超时为 90 秒，下单持有的玩家资产锁为 150 秒，两端凭证提交的审核等待超时为 120 秒。

模型同时检查金额、订单号、支付时间等区域的可见篡改迹象，返回 `tampering: "none" | "suspected" | "uncertain"`。`none` 仅表示未发现可见迹象，不能证明真实；疑似篡改或明确无法判断时拒绝自动发货，转联系 staff。正常主题、字体差异、压缩或系统隐藏状态栏本身不应作为篡改证据。

每张凭证是一笔独立付款，开启审核时逐张识别（并行请求模型）。服务端要求每一张都单独通过支付时间、收款方、篡改和订单号查重检查，同一订单号在一次提交里只能出现一次，且**各笔金额相加精确等于购物车合计**；**支付时间**须处于服务端当前时间的过去 30 分钟内，检查完整日期并拒绝未来时间和旧日期订单。任一张信息缺失、模糊或不完整时返回 `PAYMENT_PROOF_INCOMPLETE` 弹窗，要求重新上传完整清晰的支付详情截图；金额合计不符或同一笔付款传了两次返回 `PAYMENT_PROOF_AMOUNT_MISMATCH`，提示补齐每一笔；两者都保留结算页供更换图片。明确无效、疑似篡改、时间或收款方不符、订单号已用过或模型服务失败则提示联系店铺 staff。任何拒绝都不发货。

已通过审核的 `(shop_id, platform, order_number)` 唯一，每笔付款一条记录（含完整支付时间），与发货在同一数据库事务提交，防止不同玩家并发复用。

部署前应用 `0073_payment_proof_verification.sql`，本地 SQLite schema 同步建表。模型连接直接保存为店铺级 `ai.model`，不保留本轮开发过程中的中间配置格式或字段。未显式设置审核开关时，配置模型默认启用审核；显式关闭后不影响其他模型功能。启用审核但连接缺失时拒绝购买，不降级直接发货。截图来自玩家，模型识别不能证明转账真实到账。


店铺级模型接口为 `GET /staff/model`、`PUT /staff/model`、`POST /staff/model/models` 与 `POST /staff/model/test`（店主权限）。读接口只返回规范化后的基础地址、模型名、空密钥及生效的 `maxTokens`（默认 `32768`）与 `contextWindow`（默认 `262144`）；写接口接受 `{ model: { endpoint, model, apiKey, maxTokens?, contextWindow? } | null }` 并自动去除尾部 `/chat/completions` 与 `/models`，其中 `maxTokens` 为 `256`–`262144` 的整数（缺省保留原值或默认 `32768`），`contextWindow` 为 `1024`–`2097152` 的整数（缺省保留原值或默认 `262144`），且要求 `maxTokens <= contextWindow`。密钥留空保留已保存密钥，首次保存必须提供密钥。`POST /staff/model/models` 与 `POST /staff/model/test` 接受当前表单中的接口地址、模型名、可选 `maxTokens` / `contextWindow` 与可选密钥（仅在同一接口域名下才允许复用已保存密钥），分别用于拉取 OpenAI 兼容 `/models` 列表和执行轻量连通性测试。各功能在服务端调用 `readShopModel(db, shopId)`、`completeShopModel(config, messages)` 共用连接，保持各功能自己的系统提示词和输出校验。在线商店接口使用独立的 `proofVerificationEnabled` 布尔值，不再读写连接密钥。

#### 收款方关键词与后台测试

收款方关键词下方的说明用于解释核对收款方的用途，引导店主填写店铺的收款名称、昵称或账号 ID。

「在线商店」的凭证审核区域使用一组共用的收款方关键词（`store.proof_recipients`，保存为 `{ keywords: string[] }`），不再区分微信与支付宝。输入方式与资源别名一致：每条关键词独立一行输入框，末尾空行用于添加，逐条移除；最多 40 个，每个最多 100 字。模型原样提取截图中的收款方名称或账号 ID，不能读取付款方代替。服务端做 Unicode NFKC、大小写与空白归一化后，包含任意一个关键词即匹配；关键词不提供给模型，避免引导识别。配置了关键词却未显示收款方时要求重新上传；收款方不匹配时拒绝发货。关键词留空时不校验收款方。配置仅使用统一的 `keywords` 格式，不保留分平台旧格式的兼容逻辑。

收款方关键词与凭证识别测试仅在在线商店展示，店铺设置只管理共用模型连接。店主可通过 `GET/PUT /staff/model/receipt-settings` 管理关键词，通过 `POST /staff/model/test-receipt` 上传测试图片（`proof` 图片数据 URL，最多 2 MB）、`expectedAmountCents` 目标分金额，时区与真实购买一样取店铺时区。测试使用已保存的模型与关键词，共用真实购买的识别、金额、支付时间、收款方、篡改和历史订单查重逻辑，返回识别字段、是否通过和拒绝原因（模型请求失败时额外在 `reasons` 中附带上游模型返回详情，便于店主定位超限或接口错误）。测试不写入订单或凭证、不占用支付订单号、不发货；真实购买仍依赖唯一约束防止并发重复领取。测试每个店主每店每分钟最多 5 次。新增关键词配置不需要数据库迁移。

商店页面采用两栏布局，不增加内部导航：左栏是完整的自助商店（商品、售价、上架状态，以及「收款码」「兑换码购买链接」两项设置行，各写明用途、当前状态和编辑按钮），右栏是审核区域（审核开关、收款方规则及下方的凭证识别测试）。两栏始终同时展示，窄屏上下排列；审核区域内部不再另做左右分栏，也不使用审核弹窗。两项设置各用独立编辑面板。审核开关与收款方关键词统一、原子保存；商品、收款码、购买链接和审核分别保存，互不覆盖；空请求拒绝执行。收款方规则和识别测试仍由店主管理。

后台凭证测试不选时区，按店铺时区判断支付时间，结果与真实购买一致；结果下方显示所用时区。

### 凭证图片大小

玩家选图时不限原图大小，页面也不提示大小限制。`upload` 块的 `maxBytes`（凭证为每张 2 MiB，最多 4 张）限的是实际上传的内容：超过时 Web 和 App Clip 都在本机转为 JPEG，依次尝试最长边 3200（质量 0.9）、2400、1800、1400、1000，取第一个不超限的结果。第一档保留手机截图的原始分辨率，订单号等小字不会因缩放变糊。只有最后一档仍超限才报「图片过大」。上限取 2 MiB 是为了让多数手机截图原样上传：模型可能用 SynthID 检测 AI 生成水印，原图最可靠（Google 称该水印能经受有损压缩，但没有给出各压缩参数下的检出率）。凭证以 base64 data URL 保存；2 MiB 的图片约 2.8 MB，超过 D1 单行 2,000,000 字节的上限，所以每张按 900,000 字符切段，一段一行（`position` 是第几张，`part` 是第几段），读取时按顺序拼回。

### 自助购买收款码

收款码属于店铺：购物车按合计一次付清，所以不按商品配置，也应使用不带固定金额的收款码。`app_settings` 的 `store.payment_qr_links` 保存最多 4 个收款链接（HTTP(S)、wxp、weixin、alipay、alipays 协议），每个最多 2048 字符和 UTF-8 字节。后台可批量上传收款码图片（PNG/JPEG/WebP，每张最多 20 MB），在浏览器本地解析二维码，或逐条填写链接；原图不上传、不存储，重复链接去重。没有收款码时玩家端不提供自助购买。

玩家确认购买页用一个通用 `qr` 块（`id`、`items: [{ id, label, value, color? }]`、可选 `caption`）绘制收款码。一次只显示一个码，宽度上限 176px；有多个码时用竖排胶囊按钮切换，放在二维码左侧（最宽 144px），整组居中，默认第一个。按钮固定 40px 高、间距 6px，在列内垂直居中，整列高度不超过二维码卡片，按钮放不下时在这一列内上下滚动（后面还有按钮的那一侧边缘做渐隐过渡，到头后恢复）（点选中项会滚到可见处）。选中项用该码的 `color`（`#RRGGBB`）填色、白字，未选中项为描边，每个按钮前有一个同色小圆点（选中时为白）；没有 `color` 的用灰色。二维码是方的，竖排利用左右空白，不再另占一行高度。选中项只由客户端保存，切换不请求服务器，已选的凭证图片保留；只有一个码时不画分段按钮，改为在码上方显示其名称。分段名称由服务端按链接判断：`wxp:`、`weixin:` 协议或 `weixin.qq.com`、`tenpay.com` 域名为「微信」，`alipay:`、`alipays:` 协议或 `alipay.com` 域名为「支付宝」，同一应用有多个码时编号；判断不出的显示「收款码 N」（只有一个码时为「收款码」）。服务端同时给微信的码 `color: "#07c160"`、支付宝的码 `color: "#1677ff"`，判断不出的不带 `color`。Web 用 qrcode.react，App Clip 用 Core Image 本地绘制，两端在深色模式下也保持白底并保留留白。码下方一行说明提示截图保存、扫码付款后上传支付详情，无单独的提示框和收款说明复制按钮。通用图片块继续只接受允许的网络地址，不接受图片数据 URL。

## 小卖铺资源

资源配置的 `shop` 能力包含 `products`；每个商品有唯一 `id`、`name`、非空 `costs`（`assetType`、`assetCode`、`quantity`），以及 `delivery`：实体商品为 `{kind:"physical", instructions:"自取说明"}`，虚拟商品为 `{kind:"virtual", assets:[{assetType,assetCode,quantity}]}`。数量使用资产自然单位（余额以元表示）。商家可在资源编辑器的「添加能力」中启用「小卖铺」，并从侧栏进入商品配置，添加商品并编辑消耗与发放资产。也可通过商家资源创建/更新接口设置 `shop`，设为 `null` 移除能力。

小卖铺有选购页、购物车页和兑换结果页。**选购页和购物车页是一次下发的同一个页面**（`style: "screens"` 的 `segments`），两者之间来回、改数量、删除都只在客户端完成；只有「确认兑换」（`shop.checkout`，带全部商品的数量，含零）和兑换结果页的「完成」（`shop.catalog`）请求服务器。数量用 `stepper` 在客户端保存和计算（单商品最多 99 件），合计用 `tally` 在本地算出。取货和到账的说明只在兑换结果页出现一次：选购页、购物车页和确认弹窗只讲商品和价格。

- **选购页**：和自助购买商店是同一套组件（`page-blocks/cart-store.ts`）：两列商品卡片（`row` 的 `grid` 里放 `style: "tile"` 分区），卡片里是名称、单价和 `stepper`。有商品时底部栏（`section.when`）是一行矮栏：按资产合并的合计、件数和小胶囊「去结算」；购物车为空时没有底部栏。
- **购物车页**：卡片外左上方是带返回箭头的「继续选购」，卡片以大标题「购物车」开头。每件商品都有自己的一行（`section.when`，数量非零时才显示），按上架顺序排列（合计里的资产也按这个顺序）。每行可左滑删除（`row.swipe` 带 `set`，本地把数量设为 0）；数量为 0 的行连同它上方的分隔线在本地隐藏。底部栏和选购页是同一条（`shop-bar`，合计 `shop-bar-total`、按钮 `shop-bar-action` 两屏同名），进购物车时长高：合计下面换成整宽的「确认兑换」（经二次确认，弹窗里的金额取当前合计）。删空后本地换成空状态和「继续选购」。
- **兑换结果页**：居中的成功状态写明已扣除的资产，下面按需分两张卡片：「请自取」逐个列出实体商品、取货说明和件数；「已放入背包」按资产合并列出到账数量。末尾的「完成」回到选购页；它排在内容里而不吸底，以免盖住取货清单。

兑换结果存在服务端：自动刷新、回到前台或重新扫码仍停在这一页，直到点「完成」，或结算满 10 分钟后自动回到选购页（避免旧回执被当成刚买的凭据）。购物车只在当前页面里，服务器不保存：页面自动重读和兑换被拒绝时数量与所在的屏都保留，刷新网页或重新扫码后从空车的选购页开始。

### 库存

每台小卖铺各记各的库存，商品默认**不限量**；店员给某件商品填了数量才开始计数。库存存在 `resource_shop_stock`（按店铺、资源、商品），**不在商品配置里**：每卖一件它都在变，放进配置会让玩家手里的价格凭据（`quote`）跟着失效。

- **玩家页面**：计数商品剩余不超过 5 件时，价格后面写「仅剩 N 件」，为 0 时写「已售罄」；加减器的 `max` 是剩余数（最多 99），售罄时加号禁用。都是服务端用现有组件给出的，客户端不用改。库存变化后会通知正开着这台小卖铺页面的客户端重读，客户端把超出 `max` 的数量压回去。
- **兑换**：超过剩余数时整单拒绝（`SHOP_OUT_OF_STOCK`，如「「可乐」只剩 1 件」），不扣任何资产；回答带最新页面，提示以 toast 显示。扣库存是兑换事件的 `stock` 副作用，与扣资产在同一事务里。两人同时抢最后一件时，表上的约束 `resource_shop_stock_not_negative` 让后到的整笔回滚。旧版单商品兑换 `shop.exchange` 同样扣库存。
- **补货与盘点**：商家后台「小卖铺」的商品编辑器里，每件已保存的商品有「库存」一栏：「补货」在现有数量上增加，「按盘点改为」直接设为清点到的数量，「改为不限量」停止计数。改动立即生效，与保存资源无关。接口是 `POST /api/v1/shops/:shopCode/staff/resources/:resourceId/stock`，请求体 `{ operationId, productId, add }` 或 `{ operationId, productId, set }`（`set: null` 表示不限量），返回这台小卖铺全部计数商品的 `{ stock }`。除只读员工外都可以调用；`add` 只能用于已在计数的商品，结果不能为负；同一个 `operationId` 只生效一次。`set` 和已记的数量一样时什么都不写。每次改变数量记一条 `stock.adjusted` 事件（带员工、不带玩家），可在事件记录里查到，也可以订阅播报。商家资源列表里小卖铺带 `shopStock`。
- **Bot**：`库存` 查看各台小卖铺的剩余数量，店员用 `补货` 加库存，见 [integrations-and-machines.md](integrations-and-machines.md) 的 Bot 命令协议。
- **订单作废不回补库存**：作废本来就不收回任何东西（见 [orders.md](orders.md)），货是否回到货架由店员清点后用「补货」或「按盘点改为」记。
- 删除资源时一并删除它的库存。业务备份带库存（见 [shop-data-transfer.md](shop-data-transfer.md)）。上线须应用 `20261201072658_kiosk_product_stock.sql`。

旧版 `shop.exchange` 单商品兑换接口保留兼容。

兑换结果存在 `resource_shop_receipts`（按店铺、资源和玩家账号隔离，存本次订单 `receipt_json` 与过期时间 `expires_at`）。结算以请求里的数量为准；结算凭据（`quote`）绑定当前全部商品的价格与发放配置，配置变化后旧凭据拒绝结算，请求里有已下架商品同样拒绝。扣除全部商品资产、虚拟商品发放以及写入兑换结果放在同一数据库事务中；任何一项失败均保持背包原状。操作编号防止重试重复扣款。上线须应用 `20261201064528_keep_only_the_kiosk_receipt_not_carts_or_screens.sql`：它删除早先保存购物车与所在屏的两张表（未结算的购物车和 10 分钟内的兑换结果不保留），建立 `resource_shop_receipts`。

界面完全由服务端（`page-blocks/shop.ts`）组合 segments、section、row、divider、text、button、status、stepper、tally 和 footer 原语生成，客户端不含小卖铺业务逻辑；为此给通用的 `row` 增加了 `layout` 和 `swipe`、给 `button` 增加了 `size` 和 `answerAsToast`、给 `section` 和 `text` 分别增加了 `item` 和 `count` 样式（见上文），这几项需要更新 App Clip 后原生端才按新样式显示（旧版 App Clip 没有左滑删除，仍可用「−」减到 0）。商家商品编辑器使用资产名称下拉选择，分为「玩家支付」和「玩家获得」。

消费仅限当前有效背包资产，不接收法币或充值凭证；充值仍是法币换资产的独立流程。

### 独立上传充值凭证

充值 `upload` 块通过可选的 `uploadUrl` 指定同源 API 路径。Web 与 App Clip 在选图、压缩后立即 POST `{ proof: "data:image/...;base64,..." }`，成功返回 `{ key }`；表单的 `proofs` 数组仅保存键，`gift.purchase` 和 `/player/self-service-gifts` 只接受 UUID 键数组。选图后在本机读取、压缩得到预览，上传中的图片先显示为灰阶、降低不透明度的缩略图，覆盖半透明遮罩与按实际请求体上传字节计算的26px 扇形填充进度（从 12 点方向顺时针增长，不显示数字，读屏仍提供百分比）；Web 使用 XMLHttpRequest upload 事件，App Clip 使用 URLSessionTaskDelegate 的发送字节回调，传输到 100% 后显示服务端下发的 `processingLabel`（处理中…），等待服务器返回键；单张上传成功立即去掉遮罩并恢复彩色预览，只有返回键的图片进入表单。上传中禁用提交，失败移除临时预览、显示错误并允许重新选图。未指定 `uploadUrl` 的通用块保持本地 data URL 行为。

接口为 `/api/v1/shops/:shopCode/player/proof-uploads`，单张最多 2 MiB，每玩家每店每分钟 20 次；读取 `GET /:key` 返回 `{ proof }` 恢复预览，禁止缓存。上传和读取都要求绑定玩家，键仅限同店同玩家使用，有效期 24 小时；临时数据分段保存在 `payment_proof_uploads`，定时任务分批清除过期数据，店铺备份不导出临时上传，删除店铺时一并删除。提交失败可以复用未过期的键；成功或拒绝订单继续按原规则保存凭证副本，重放已完成操作不依赖临时图片。凭证审核仍在提交时执行，客户端仍保留 120 秒审核等待时间。部署前应用 `20261130061710_payment_proof_uploads.sql`。

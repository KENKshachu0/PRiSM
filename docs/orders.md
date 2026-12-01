# 订单与否决

## 什么算订单

订单就是事件日志里玩家拿到东西的事件，没有另外的订单表：

| 类型（`type`） | 事件 | `payload` 里的主要内容 |
| --- | --- | --- |
| `purchase` 充值购买 | `gift.purchased` | `orderId`、`items`、`presentName`、`price`（分）、`grants`；审核过凭证的另有 `payments` 与 `timeZone` |
| `redeem` 兑换码兑换 | `gift.redeemed` | `presentId`、`presentName`、`codeId`、`code`、`granted` |
| `kiosk` 小卖铺兑换 | `kiosk.exchanged` | `orderId`、`resourceName`、`summary`、`costSummary`、`items` |

这三种事件和它们引起的改动在同一次提交里写入（见 [architecture.md](architecture.md) 的「事件与副作用」），发放成功的订单不会漏记。删除资源不会删掉它们。员工手动调整余额或资产、结账、新玩家赠礼不是订单。

事件机制重构之前的小卖铺兑换当时没有事件，只在资产流水里（`assets.recorded`），不出现在订单列表中。

否决小卖铺订单不回补库存；货回到货架时由店员在商品编辑器里补货或盘点（见 [player-page.md](player-page.md) 的「库存」）。

## 付款信息

开启凭证审核时，模型从每张凭证上读出的平台、支付订单号、支付时间和金额记在事件的 `payload.payments` 里：每项是 `{ proof, platform, orderNumber, amountCents, paymentTime }`，`proof` 是第几张凭证（从 1 起），`paymentTime` 是凭证上显示的当地时间，时区是同一事件的 `timeZone`（店铺时区）。

- 通过的购买另有 `payment` 副作用：写入 `verified_payment_receipts`（主键是平台与支付订单号，`purchase_id` 是购买事件的 ID），事件的 `effects` 里记下用掉了哪几笔付款。同一笔付款的第二次使用会让整次提交失败。
- 被拒绝的购买（`gift.purchase.refused`）只带模型实际读到的字段，读不到的字段省略，一项都读不到的凭证不列出；不占用付款订单号。
- 未开启审核时没有模型识别，事件里没有 `payments`。

后台订单列表、操作记录和 bot 播报消息都显示这些付款信息。

## 否决

员工可以把订单标记为无效。**否决不扣回、也不退回任何物品**，只表示这笔订单不算数，供以后的统计排除。需要处理玩家资产时另行在玩家页调整。否决不影响兑换码和限领次数，付款订单号仍然算用过。

否决和撤销否决各是一个新事件（`order.voided`、`order.restored`），`payload.orderEventId` 指向订单事件，`staff_id` 是操作人，`payload.reason` 是填写的原因。订单事件本身不修改。订单当前状态取最后一个标记，没有标记过的订单有效。这两种事件出现在操作记录的「充值与兑换」分类里。

统计有效订单时，从上表三种事件里排除最后一个标记为 `order.voided` 的订单；查询条件已由 `listShopEvents` 的 `orderStatus` 提供，部分索引 `shop_events_order_marks` 支撑。

## 接口与后台

后台在「历史 → 订单」查看，可按类型和状态筛选；有写权限的员工可以否决和撤销否决，充值购买可展开查看凭证图片。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/v1/shops/:shopCode/staff/orders?type=all\|purchase\|redeem\|kiosk&status=all\|valid\|voided&playerId=&limit=&before=` | 返回 `{ orders, nextCursor }`。每个订单是事件的展示结构，另有 `type` 和 `voided`（`null`，或 `{ at, staff, reason }`）。`limit` 默认 50、最多 200。只读员工可读 |
| `POST` | `/api/v1/shops/:shopCode/staff/orders/:orderId/void` | `{ reason? }`（最多 500 字）。`:orderId` 是订单事件的 `id`。已否决返回 409 `ORDER_STATE_CHANGED`，不是订单返回 404 `ORDER_NOT_FOUND`；只读员工 403 |
| `POST` | `/api/v1/shops/:shopCode/staff/orders/:orderId/restore` | 撤销否决，错误同上 |

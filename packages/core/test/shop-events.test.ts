import { describe, expect, test } from "bun:test";
import {
  describeEventDisplay,
  describeEventEffect,
  describeEventEffects,
  recordKinds,
  type EffectLabelContext,
  type EventEffectRecord,
} from "../src/index.js";

describe("self-declared event effect descriptors", () => {
  const ctx: EffectLabelContext = {
    assetName: (type, code) => ({ "currency:paid": "充值余额", "item:ticket": "兑换券" } as Record<string, string>)[`${type}:${code}`],
    presentName: (id) => ({ gift1: "开业礼包" } as Record<string, string>)[id],
    planName: (id) => ({ plan1: "畅玩套餐" } as Record<string, string>)[id],
    resourceName: (id) => ({ t1: "1 号麻将桌", t2: "2 号麻将桌", k1: "前台小卖铺" } as Record<string, string>)[id],
  };

  test("covers every EventEffectRecord kind with template, params, and rendered text", () => {
    const samples: EventEffectRecord[] = [
      { kind: "asset", assetType: "currency", assetCode: "paid", delta: 5000, reason: "wallet.adjust" },
      { kind: "asset", assetType: "item", assetCode: "ticket", delta: -2, reason: "kiosk.exchange" },
      { kind: "claim", presentId: "gift1", codeId: "code1" },
      { kind: "player" },
      { kind: "player_update", status: "disabled", reportExcluded: true, privacyMode: false },
      { kind: "player_delete", displayName: "测试玩家", identityCount: 1 },
      { kind: "player_identity", action: "bind", provider: "qq", subject: "12345" },
      { kind: "payment", platform: "wechat", orderNumber: "WX-001" },
      { kind: "visit", sessionId: "s1", change: "opened", planId: "plan1" },
      { kind: "seat", resourceId: "t2", leftResourceId: "t1" },
      { kind: "bill", checkoutId: "chk-1" },
      { kind: "proofs", orderId: "ord-1", count: 2 },
      { kind: "kiosk_cart", resourceId: "k1" },
      { kind: "occupancy", resourceId: "m1", action: "started" },
      { kind: "stock", resourceId: "k1", productId: "cola", productName: "可乐", delta: -2 },
      { kind: "binding_code" },
      { kind: "staff_access", staffId: "account:u1", name: "小林", from: "none", to: "viewer" },
      { kind: "player_card", cardId: "c1", cardType: "aime" },
      { kind: "cashier_card", cardKind: "felica" },
      { kind: "receipt_closed", resourceId: "k1" },
      { kind: "identity_conversion", sourceProvider: "qq", targetProvider: "onebot" },
      { kind: "config", entity: "resource", id: "m1", name: "1 号机", action: "updated", changes: [{ field: "name", from: "旧名", to: "1 号机" }] },
      { kind: "pricing_schedule", changeId: "c1", name: "2026-12-05 10:00 的调价计划", action: "applied" },
      { kind: "redeem_codes", presentId: "gift1", presentName: "开业礼包", codeIds: ["a", "b"] },
    ];

    // Verify exhaustive coverage of all descriptor keys
    const coveredKinds: string[] = [...new Set(samples.map((s) => s.kind))];
    expect(coveredKinds.sort()).toEqual([...recordKinds].sort());

    const described = describeEventEffects(samples, ctx);
    expect(described.map((d) => [d.kind, d.label, d.text])).toEqual([
      ["asset", "资产变动", "充值余额 +50.00"],
      ["asset", "资产变动", "兑换券 -2"],
      ["claim", "领取礼物", "领取 开业礼包（兑换码）"],
      ["player", "新建玩家", "创建玩家档案"],
      ["player_update", "玩家资料", "状态：已停用，报表：排除，隐私模式：关闭"],
      ["player_delete", "删除玩家", "删除玩家档案「测试玩家」"],
      ["player_identity", "外部身份", "绑定 qq:12345"],
      ["payment", "付款凭证", "微信单号 WX-001"],
      ["visit", "计费场次", "开始 畅玩套餐"],
      ["seat", "桌位变更", "换桌 1 号麻将桌 → 2 号麻将桌"],
      ["bill", "账单", "生成账单"],
      ["proofs", "转账凭证", "保存 2 张凭证"],
      ["kiosk_cart", "小卖铺结算", "前台小卖铺 显示兑换结果"],
      ["occupancy", "上机占座", "在 m1 上机"],
      ["stock", "商品库存", "可乐 库存 -2"],
      ["binding_code", "绑定验证码", "验证码已使用"],
      ["staff_access", "账务权限", "「小林」的账务权限 无 → 账务查看"],
      ["player_card", "实体卡", "绑定一张 aime 卡"],
      ["cashier_card", "前台档案卡", "用 felica 卡建立前台档案"],
      ["receipt_closed", "兑换小票", "前台小卖铺 的小票已看过"],
      ["identity_conversion", "身份类型转换", "qq 身份改为 onebot"],
      ["config", "配置修改", "修改资源「1 号机」：名称 旧名 → 1 号机"],
      ["pricing_schedule", "调价计划", "生效「2026-12-05 10:00 的调价计划」"],
      ["redeem_codes", "兑换码", "新增 2 个「开业礼包」的兑换码"],
    ]);

    expect(described[0]!.template).toBe("{asset} {delta}");
    expect(described[0]!.params).toMatchObject({ asset: "充值余额", delta: "+50.00" });
  });

  test("falls back gracefully to raw IDs when context is omitted", () => {
    expect(describeEventEffect({ kind: "claim", presentId: "gift1", codeId: null })).toEqual({
      kind: "claim",
      label: "领取礼物",
      template: "领取 {present}",
      params: { present: "gift1" },
      text: "领取 gift1",
    });
    expect(describeEventEffect({ kind: "seat", resourceId: null, leftResourceId: null })).toMatchObject({
      label: "桌位变更",
      text: "清除座位",
    });
    expect(describeEventEffects(undefined)).toEqual([]);
  });

  test("self-declared event display descriptions cover device, shop, change, and refused events", () => {
    expect(describeEventDisplay({
      kind: "signal",
      name: "cabinet.coin",
      capability: "hinata_io",
      payload: { coins: 2, previousCredit: 1, credit: 3 },
    })).toEqual({
      title: "机台投币",
      details: ["投入 2 枚", "本次读数：1 → 3 币"],
    });

    expect(describeEventDisplay({
      kind: "signal",
      name: "machine.login",
      capability: "aime",
      payload: { result: "ok", responseCode: 200 },
    })).toEqual({
      title: "机台刷卡登录",
      details: ["结果：ok", "HTTP 200"],
    });

    expect(describeEventDisplay({
      kind: "signal",
      name: "checkout.refused",
      capability: "shop",
      payload: { code: "INSUFFICIENT_BALANCE", bill: { settlementPreview: { total: 25.5 } } },
    })).toEqual({
      title: "结账被拒绝",
      details: ["余额不足", "应付 ¥25.50"],
    });

    expect(describeEventDisplay({
      kind: "change",
      name: "power",
      capability: "power",
      payload: { to: "on" },
    })).toEqual({
      title: "电源已开启",
      details: [],
    });
  });
});

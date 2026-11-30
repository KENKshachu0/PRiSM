import { describe, expect, test } from "bun:test";
import {
  describeEventEffect,
  describeEventEffects,
  effectDescriptors,
  type EffectLabelContext,
  type EventEffectRecord,
} from "../src/shop-events.js";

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
      { kind: "player_update", status: "disabled", displayName: "小明", reportExcluded: true, privacyMode: false },
      { kind: "player_identity", action: "bind", provider: "qq", subject: "12345" },
      { kind: "payment", platform: "wechat", orderNumber: "WX-001" },
      { kind: "visit", sessionId: "s1", change: "opened", planId: "plan1" },
      { kind: "seat", resourceId: "t2", leftResourceId: "t1" },
      { kind: "bill", checkoutId: "chk-1" },
      { kind: "proofs", orderId: "ord-1", count: 2 },
      { kind: "kiosk_cart", resourceId: "k1" },
    ];

    // Verify exhaustive coverage of all descriptor keys
    const coveredKinds: string[] = [...new Set(samples.map((s) => s.kind))];
    expect(coveredKinds.sort()).toEqual(Object.keys(effectDescriptors).sort());

    const described = describeEventEffects(samples, ctx);
    expect(described.map((d) => [d.kind, d.label, d.text])).toEqual([
      ["asset", "资产变动", "充值余额 +50.00"],
      ["asset", "资产变动", "兑换券 -2"],
      ["claim", "领取礼物", "领取 开业礼包（兑换码）"],
      ["player", "新建玩家", "创建玩家档案"],
      ["player_update", "玩家资料", "状态：已停用，昵称：小明，报表：排除，隐私模式：关闭"],
      ["player_identity", "外部身份", "绑定 qq:12345"],
      ["payment", "付款凭证", "微信单号 WX-001"],
      ["visit", "计费场次", "开始 畅玩套餐"],
      ["seat", "桌位变更", "换桌 1 号麻将桌 → 2 号麻将桌"],
      ["bill", "生成账单", "账单 chk-1"],
      ["proofs", "转账凭证", "保存 2 张凭证"],
      ["kiosk_cart", "小卖铺结算", "清空 前台小卖铺 购物车"],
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
});

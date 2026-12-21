import { describe, expect, it } from "bun:test";
import {
  announcementCatalog,
  announcementDeliveries,
  announcementEventLabels,
  announcementKeyOf,
  announcementLabel,
  announcementSamplesOf,
  announcementParamsOf,
  announcementTags,
  announcementWhere,
  extractAnnouncementValues,
  isAnnouncementKey,
  isShopAnnouncementSource,
  shopAnnouncementSources,
  type AnnouncementGroup,
} from "../src/index";

describe("shop announcement catalog", () => {
  it("derives preview samples only from each event's declared parameters", () => {
    for (const entry of announcementCatalog) {
      expect(announcementSamplesOf(entry.key)).toEqual(Object.fromEntries(
        Object.entries(announcementParamsOf(entry.key)).map(([key, param]) => [key, param.sample]),
      ));
      for (const match of entry.text.matchAll(/\{(\w+)\}/g)) {
        expect(announcementSamplesOf(entry.key)).toHaveProperty(match[1]!);
      }
      expect(entry.tags.length).toBeGreaterThan(0);
      expect(entry).not.toHaveProperty("topic");
    }
    expect(announcementSamplesOf("unknown.event")).toEqual({});
    expect(announcementSamplesOf("power.on.sent")).not.toHaveProperty("bill");
  });

  it("names every entry once, by the event it is", () => {
    const keys = announcementCatalog.map((entry) => entry.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(isAnnouncementKey("card.consumed")).toBe(true);
    expect(isAnnouncementKey("card")).toBe(false);
    // An attempt's outcomes say which they are; a fact is just its name.
    expect(announcementLabel("power.on.sent")).toBe("开机 · 已发出");
    expect(announcementLabel("power.off.idle.sent")).toBe("闲置自动关机");
    expect(announcementLabel("power.changed.on")).toBe("设备开机");
  });

  it("tells an event under its own key, how an attempt went, and a slice the shop sees as its own", () => {
    expect(announcementKeyOf({ type: "power.on.requested" })).toBeNull();
    expect(announcementKeyOf({ type: "power.on.sent", via: "page" })).toBe("power.on.sent");
    expect(announcementKeyOf({ type: "power.on.unanswered" })).toBe("power.on.failed");
    expect(announcementKeyOf({ type: "coin.refused" })).toBe("coin.refused");
    expect(announcementKeyOf({ type: "power.off.sent", via: "system" })).toBe("power.off.idle.sent");
    expect(announcementKeyOf({ type: "coin.sent", via: "system", payload: { cause: "card" } })).toBe("coin.auto.sent");
    // Only a switch a current watcher saw happen: a first snapshot or a return from unavailable is not news.
    expect(announcementKeyOf({ type: "power.changed", payload: { to: "on", switched: { from: "off", to: "on" } } })).toBe("power.changed.on");
    expect(announcementKeyOf({ type: "climate.changed", payload: { to: { mode: "off" }, switched: { from: "on", to: "off" } } })).toBe("power.changed.off");
    expect(announcementKeyOf({ type: "power.changed", payload: { to: "on" } })).toBeNull();
    expect(announcementKeyOf({ type: "card.consumed" })).toBe("card.consumed");
    expect(announcementKeyOf({ type: "entry.refused" })).toBe("entry.refused");
    expect(announcementKeyOf({ type: "card.state" })).toBeNull();
    expect(announcementKeyOf({ type: "seat.changed", payload: { joined: true, moved: true } })).toBe("seat.joined");
    expect(announcementKeyOf({ type: "seat.changed", payload: { joined: false, moved: true } })).toBe("seat.left");
    // The others at the table hear of the move only to refresh their pages.
    expect(announcementKeyOf({ type: "seat.changed", payload: { joined: true, moved: false } })).toBeNull();
    // The idle rule switching an air conditioner off is nobody's doing.
    expect(announcementKeyOf({ type: "climate.off.sent", via: "system" })).toBe("climate.off.idle.sent");
    expect(announcementKeyOf({ type: "climate.off.failed", via: "system" })).toBeNull();
    expect(announcementKeyOf({ type: "climate.off.sent", via: "page" })).toBe("climate.off.sent");
    expect(announcementKeyOf({ type: "game.restarted", payload: { repeat: true } })).toBeNull();
    expect(announcementKeyOf({type:"host.maintenance.changed",payload:{to:true}})).toBe("host.maintenance.entered");
    expect(announcementKeyOf({type:"host.maintenance.changed",payload:{to:false}})).toBe("host.maintenance.exited");
    expect(announcementKeyOf({type:"host.maintenance.changed",payload:{to:"true"}})).toBeNull();
    expect(announcementKeyOf({ type: "door.open.sent", via: "page" })).toBe("door.open.sent");
    expect(announcementKeyOf({ type: "door.unlock.sent", via: "merchant" })).toBe("door.unlock.sent");
    expect(announcementKeyOf({ type: "door.lock.sent", via: "merchant" })).toBe("door.lock.sent");
    expect(announcementKeyOf({ type: "download.completed", via: "relay" })).toBe("download.completed");
    expect(announcementKeyOf({ type: "download.failed", via: "relay" })).toBe("download.failed");
    expect(announcementKeyOf({ type: "download.captcha_required", via: "relay" })).toBe("download.captcha_required");
    expect(announcementKeyOf({ type: "archive.completed", via: "relay" })).toBe("archive.completed");
    expect(announcementKeyOf({ type: "archive.failed", via: "relay" })).toBe("archive.failed");
    expect(announcementKeyOf({ type: "game.restarted", via: "relay" })).toBe("game.restarted");
    expect(announcementKeyOf({ type: "node.online", via: "relay" })).toBe("node.online");
    expect(announcementKeyOf({ type: "node.offline", via: "relay" })).toBe("node.offline");
    expect(announcementKeyOf({ type: "door.passage_mode.sent", via: "merchant" })).toBe("door.passage_mode.sent");
    expect(announcementKeyOf({ type: "door.record", payload: { recordType: 4 } })).toBe("door.record");
    expect(announcementKeyOf({ type: "door.record", payload: { recordType: 29 } })).toBe("door.alert");
    expect(announcementKeyOf({ type: "door.record", payload: { recordType: 48 } })).toBe("door.alert");
    expect(announcementKeyOf({ type: "door.battery.low", via: "api" })).toBe("door.battery.low");
  });

  it("derives tags, labels, and parameter extractors from the self-describing registry", () => {
    expect(announcementTags).toContain("门锁");
    expect(announcementTags).toContain("告警");
    expect(announcementEventLabels["door.record"]).toBe("门锁开锁记录");
    expect(announcementEventLabels["door.alert"]).toBe("门锁异常告警");
    expect(announcementEventLabels["door.battery.low"]).toBe("门锁低电量");

    expect(
      extractAnnouncementValues("door.record", {
        payload: { recordTypeLabel: "密码开锁", username: "player1", success: true, electricQuantity: 80 },
      }),
    ).toEqual({
      method: "密码开锁",
      actor: "player1",
      result: "成功",
      battery: "80",
    });

    expect(
      extractAnnouncementValues("door.passage_mode.sent", {
        payload: { enabled: true, isAllDay: false, startMinutes: 540, endMinutes: 1320 },
      }),
    ).toEqual({ mode: "09:00–22:00" });

    expect(
      extractAnnouncementValues("door.battery.low", {
        payload: { electricQuantity: 15 },
      }),
    ).toEqual({ battery: "15" });

    expect(
      extractAnnouncementValues("assets.adjusted", {
        payload: { reason: "机台吞币补偿" },
        effects: [
          {
            kind: "asset",
            label: "资产变动",
            template: "{asset} {delta}",
            params: { asset: "兑换券", delta: "+3" },
            text: "兑换券 +3",
          },
        ],
      }),
    ).toEqual({ effects: "兑换券 +3", reason: "机台吞币补偿" });

    expect(
      extractAnnouncementValues("session.started", {
        payload: {},
        effects: [
          {
            kind: "visit",
            label: "计费场次",
            template: "{action} {plan}",
            params: { action: "开始", plan: "畅玩套餐", sessionId: "s1" },
            text: "开始 畅玩套餐",
          },
        ],
      }),
    ).toEqual({ plan: "畅玩套餐", effects: "开始 畅玩套餐" });

    expect(
      extractAnnouncementValues("climate.set_temperature.sent", {
        payload: { temperature: 25 },
      }),
    ).toEqual({ temperature: "25" });

    expect(
      extractAnnouncementValues("key.press.sent", {
        payload: { label: "投币键" },
      }),
    ).toEqual({ key: "投币键" });

    expect(
      extractAnnouncementValues("key.press.sent", {
        payload: { keyName: "测试键", key: 112 },
      }),
    ).toEqual({ key: "测试键" });

    expect(
      extractAnnouncementValues("door.passage_mode.sent", {
        payload: { passageMode: { enabled: false, isAllDay: true } },
      }),
    ).toEqual({ mode: "关闭常开" });

    expect(
      extractAnnouncementValues("door.passage_mode.sent", {
        payload: { enabled: false, isAllDay: true },
      }),
    ).toEqual({ mode: "关闭常开" });
  });

  it("previews a self-service purchase as the purchase, not as the sample checkout bill", () => {
    const { bill } = announcementSamplesOf("gift.purchased");
    expect(bill).toStartWith("充值购买（已发放）");
    expect(bill).not.toContain("结算账单");
  });

  it("says where something came from before its verb", () => {
    expect(announcementWhere("page")).toBe("在扫码页");
    expect(announcementWhere("bot")).toBe("通过 Bot ");
    expect(announcementWhere("relay")).toBe("");
  });

  it("names every source a device event can record", () => {
    expect(shopAnnouncementSources.map((source) => source.channel).sort())
      .toEqual(["api", "bot", "ha", "merchant", "page", "relay", "system"]);
    expect(isShopAnnouncementSource("page")).toBe(true);
    expect(isShopAnnouncementSource("phone")).toBe(false);
  });
});

describe("how a bot says an announcement", () => {
  const group = (group: Partial<AnnouncementGroup>): AnnouncementGroup =>
    ({ id: "g", name: "播报组", to: [], events: {}, templates: {}, ...group });
  const on = (...keys: string[]) => Object.fromEntries(keys.map((key) => [key, { on: true, sources: [] }]));

  it("says nothing a group does not hear, or hears switched off", () => {
    expect(announcementDeliveries([], { key: "card.consumed", via: "relay" })).toEqual([]);
    expect(announcementDeliveries([group({ events: on("occupancy.started"), to: ["onebot:42"] })], { key: "card.consumed" })).toEqual([]);
    expect(announcementDeliveries([group({ events: { "card.consumed": { on: false, sources: [] } }, to: ["onebot:42"] })], { key: "card.consumed" })).toEqual([]);
  });

  it("says it in the group's own words, at a group and a person alike", () => {
    const templates = { "announce.card.consumed.message": "{player} 来了" };
    expect(announcementDeliveries([group({ events: on("card.consumed"), to: ["onebot:42", "onebot:private:10001"], templates })], { key: "card.consumed" }))
      .toEqual([{ to: ["onebot:42", "onebot:private:10001"], templates, ignorePrivacyMode: false }]);
  });

  it("hears an event only from the sources the group names for it, and from anywhere when it names none", () => {
    const groups = [group({ events: { "checkout.settled": { on: true, sources: ["page"] }, "card.consumed": { on: true, sources: [] } }, to: ["onebot:9"] })];
    expect(announcementDeliveries(groups, { key: "checkout.settled", via: "page" })).toHaveLength(1);
    expect(announcementDeliveries(groups, { key: "checkout.settled", via: "bot" })).toEqual([]);
    expect(announcementDeliveries(groups, { key: "checkout.settled" })).toEqual([]);
    expect(announcementDeliveries(groups, { key: "card.consumed" })).toHaveLength(1);
  });

  it("says it once per group, and once at a destination two groups name, in the first group's words", () => {
    const first = group({ id: "a", events: on("card.consumed"), to: ["onebot:42", "onebot:private:10001"], templates: { "announce.card.consumed.message": "A" } });
    const second = group({ id: "b", events: on("card.consumed"), to: ["onebot:7", "onebot:42", "kook:private:k9"], templates: { "announce.card.consumed.message": "B" } });
    expect(announcementDeliveries([first, second], { key: "card.consumed" })).toEqual([
      { to: ["onebot:42", "onebot:private:10001"], templates: first.templates, ignorePrivacyMode: false },
      { to: ["onebot:7", "kook:private:k9"], templates: second.templates, ignorePrivacyMode: false },
    ]);
  });
});

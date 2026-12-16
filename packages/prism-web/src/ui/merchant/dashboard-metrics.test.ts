import { describe, expect, it } from "vitest";
import { createDefaultBotConfigV2 } from "@prism/core";
import type { MerchantBot, Resource, ResourceOccupancyView } from "../../api";
import {
  deltaIndicator,
  diffLocalDays,
  formatDurationSummary,
  ioStatusLabel,
  paymentShares,
  peakHourSummary,
  summarizeDashboardDevices,
} from "./dashboard-metrics";

const merchantBot = (over: Partial<MerchantBot> = {}): MerchantBot => ({
  id: "bot-1",
  publicId: "b1",
  shopId: "s1",
  name: "店铺 Bot",
  enabled: true,
  adapter: "koishi",
  config: createDefaultBotConfigV2("koishi"),
  hasBotToken: true,
  botLastUsedAt: "2026-10-20T00:00:00Z",
  botOnline: true,
  hasQqOfficialSecret: false,
  qqOfficialWebhookUrl: "https://example.com/integration/qq-bot/b1",
  qqOfficialLastWebhookAt: null,
  createdAt: "2026-10-20T00:00:00Z",
  updatedAt: "2026-10-20T00:00:00Z",
  ...over,
});

const machine = (over: Partial<Resource> = {}): Resource => ({
  id: "m1",
  publicId: "p1",
  shopId: "s1",
  shopPublicId: "shop",
  name: "机台",
  aliases: [],
  enabled: true,
  kind: "machine",
  hasHinata: false,
  hinataUrl: null,
  homeAssistant: null,
  ttlockLockId: null,
  table: null,
  coinKey: 0,
  coinAfterSwipe: false,
  relayConnection: "external",
  ...over,
});

describe("dashboard metrics", () => {
  it("computes delta indicators with zero-base handling", () => {
    expect(deltaIndicator(0, 0)).toEqual({ direction: "flat", percent: 0, text: "0%" });
    expect(deltaIndicator(120, 0)).toEqual({ direction: "up", percent: null, text: "" });
    expect(deltaIndicator(125, 100)).toEqual({ direction: "up", percent: 25, text: "+25%" });
    expect(deltaIndicator(75, 100)).toEqual({ direction: "down", percent: -25, text: "-25%" });
    expect(deltaIndicator(100.01, 100)).toEqual({ direction: "flat", percent: 0, text: "0%" });
  });

  it("summarizes device health, occupancy, and alert priority", () => {
    const devices: Resource[] = [
      machine({
        id: "idle",
        name: "空闲机台",
        homeAssistant: { url: "https://ha", entityId: "switch.idle" },
      }),
      machine({
        id: "occ",
        name: "占用机台",
        homeAssistant: { url: "https://ha", entityId: "switch.occ" },
        relayConnection: "embedded",
        relayOnline: true,
        io: { version: "1.3.0", readers: 1, credit: 4 },
      }),
      machine({
        id: "fault",
        name: "无读卡器机台",
        relayConnection: "embedded",
        relayOnline: true,
        io: { version: "1.3.0", readers: 0, credit: 2 },
      }),
      machine({
        id: "ac_on",
        name: "空调",
        climate: { url: "https://ha", entityId: "climate.hall", hasSwitch: false, allowModeControl: true, allowFanControl: true, tempMin: 16, tempMax: 30, tempStep: 1 },
      }),
      machine({ id: "disabled", name: "停用设备", enabled: false }),
    ];
    const bots: MerchantBot[] = [
      merchantBot({ id: "bot_on", name: "在线 Bot", hasBotToken: true, botOnline: true }),
      merchantBot({ id: "bot_off", name: "离线 Bot", hasBotToken: true, botOnline: false }),
    ];

    const states = {
      idle: { watching: true, power: "off" as const },
      occ: { watching: true, power: "on" as const },
      ac_on: {
        watching: true,
        climate: { mode: "cool", temperature: 24, fanMode: "auto" },
      },
    };
    const occupancy: Record<string, ResourceOccupancyView> = {
      occ: {
        resourceId: "occ",
        capacity: 1,
        source: "hinata_io",
        occupants: [
          {
            playerId: "p1",
            displayName: "玩家一",
            startedAt: "2026-11-22T10:00:00Z",
            lastSeenAt: "2026-11-22T10:15:00Z",
            expiresAt: null,
            billing: true,
          },
        ],
      },
    };
    const summary = summarizeDashboardDevices(
      devices,
      states,
      occupancy,
      { idle: "2026-11-22T12:00:00Z" },
      false,
      bots,
    );

    // Standalone bots are counted in botOnline/botTotal, not physical device total/running/items.
    expect(summary.total).toBe(4);
    expect(summary.disabledCount).toBe(1);
    // Only powered-on hardware (`occ`) and active climate (`ac_on`) count as running; IO-only `fault` does not.
    expect(summary.running).toBe(2);
    expect(summary.poweredOn).toBe(1);
    expect(summary.occupied).toBe(1);
    expect(summary.totalOccupants).toBe(1);
    expect(summary.ioOnline).toBe(2);
    expect(summary.ioTotal).toBe(2);
    expect(summary.botOnline).toBe(1);
    expect(summary.botTotal).toBe(2);
    expect(summary.alertCount).toBe(1);
    expect(summary.countingDownCount).toBe(0);
    // Alerts come first, then occupied, then running climate, then idle.
    expect(summary.items.map((item) => item.device.id)).toEqual([
      "fault",
      "occ",
      "ac_on",
      "idle",
    ]);
  });

  it("finds peak arrival hour and normalizes payment shares to 100%", () => {
    const hours = Array.from({ length: 24 }, () => 0);
    expect(peakHourSummary(hours)).toBeNull();
    hours[19] = 14;
    hours[14] = 8;
    expect(peakHourSummary(hours)).toEqual({
      hour: 19,
      count: 14,
      total: 22,
      label: "19:00",
    });

    const shares = paymentShares([
      { method: "balance", revenue: 33.33, count: 1 },
      { method: "wechat", revenue: 33.33, count: 1 },
      { method: "cash", revenue: 33.34, count: 1 },
    ]);
    expect(shares.reduce((sum, s) => sum + s.percent, 0)).toBe(100);
    expect(formatDurationSummary(0)).toBeNull();
    expect(formatDurationSummary(135)).toEqual({ hours: 2, minutes: 15 });
    expect(diffLocalDays("2026-11-16", "2026-11-22")).toBe(6);
    expect(diffLocalDays("2026-11-22", "2026-11-22")).toBe(0);
    expect(diffLocalDays("2026-11-23", "2026-11-22")).toBe(-1);
    expect(Number.isNaN(diffLocalDays("2026-02-30", "2026-03-01"))).toBe(true);
  });

  it("formats dashboard IO status without reader counts when readers are online", () => {
    expect(ioStatusLabel({ tone: "off", readers: 1 })).toBe("IO 离线");
    expect(ioStatusLabel({ tone: "on", readers: 0 })).toBe("无读卡器");
    expect(ioStatusLabel({ tone: "on", readers: 1 })).toBe("IO 在线");
    expect(ioStatusLabel({ tone: "on", readers: 2 })).toBe("IO 在线");
    expect(ioStatusLabel({ tone: "on", readers: null })).toBe("IO 在线");
    expect(ioStatusLabel({ tone: "unsure", readers: null })).toBe("IO 连接未知");
  });

  it("raises a dashboard alert for low-battery door locks", () => {
    const summary = summarizeDashboardDevices(
      [
        machine({
          id: "door-low",
          name: "门店大门",
          ttlockLockId: 101,
          door: {
            lockId: 101,
            lockAlias: "大门",
            lockMac: null,
            electricQuantity: 12,
            electricUpdatedAt: null,
            liveBatteryQueriedAt: null,
            hasGateway: true,
            openState: null,
            openStateUpdatedAt: null,
            passageMode: null,
            featureValue: null,
            modelNum: null,
            firmwareRevision: null,
            syncedAt: null,
            lowBattery: true,
            features: null,
          },
          coinEnabled: false,
        }),
      ],
      null,
      {},
      {},
      false,
    );
    expect(summary.alertCount).toBe(1);
    expect(summary.items[0]?.alert).toBe(true);
  });

  it("counts configured stateless QQ Official Bots as online without raising offline alerts", () => {
    const qqBot = merchantBot({
      id: "qq-bot",
      name: "QQ 官方机器人",
      adapter: "qq_official",
      hasBotToken: false,
      hasQqOfficialSecret: true,
      botOnline: null,
      config: {
        ...createDefaultBotConfigV2("qq_official"),
        connection: {
          adapter: "qq_official",
          qqOfficial: {
            appId: "11111111",
            sandbox: false,
            richMessages: true,
            welcomeEnabled: true,
            nameDisplayMode: "group_card",
            quickActions: [],
            broadcastQuickActions: true,
          },
        },
      },
    });
    const summary = summarizeDashboardDevices([], null, {}, {}, false, [qqBot]);
    expect(summary.botTotal).toBe(1);
    expect(summary.botOnline).toBe(1);
    expect(summary.alertCount).toBe(0);
  });
});

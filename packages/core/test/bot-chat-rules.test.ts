import { describe, expect, it } from "bun:test";
import {
  BOT_CONFIG_EXPORT_FORMAT,
  BOT_CONFIG_EXPORT_VERSION,
  countActiveBotBroadcastChannels,
  exportBotConfig,
  parseBotConfigImport,
  resolveBotAnnouncementDeliveries,
  resolveBotChatPolicy,
  resolveBotScheduledRules,
  synthesizeBotChatRulesFromLegacy,
  type BotChatRule,
  type BotChatRulesSource,
} from "../src/index";

describe("bot-chat-rules", () => {
  it("synthesizes canonical chatRules from legacy replyGroups, announceGroups, and knownGroups", () => {
    const synthesized = synthesizeBotChatRulesFromLegacy({
      playerCommands: "all",
      replyGroups: [
        {
          id: "staff",
          name: "店员群",
          role: "admin",
          to: ["qqbot:G_ADMIN"],
          templates: { "wallet.success": "管理余额 {balance} {currency}" },
          ignorePrivacyMode: false,
        },
        {
          id: "muted",
          name: "通知群",
          role: "disabled",
          to: ["onebot:999"],
          templates: {},
        },
      ],
      announceGroups: [
        {
          id: "ann-1",
          name: "播报",
          to: ["qqbot:G_ADMIN", "onebot:999"],
          events: { "session.started": { on: true, sources: ["page"] } },
          templates: { "announce.session.started.message": "{player} 上机了" },
          ignorePrivacyMode: true,
          schedules: [
            {
              id: "sched-1",
              enabled: true,
              time: "10:00",
              text: "开店啦",
              weekdays: [1, 2],
            },
          ],
        },
      ],
      qqOfficial: {
        knownGroups: [{ groupOpenId: "G_LEGACY_ADMIN", showAdminCommands: true }],
      },
    });

    // Legacy allowlist without "*" synthesizes explicit disabled wildcard fallback.
    expect(synthesized.find((r) => r.channel === "*")?.role).toBe("disabled");

    const adminRule = synthesized.find((r) => r.channel === "qqbot:G_ADMIN");
    expect(adminRule).toBeDefined();
    expect(adminRule?.role).toBe("admin");
    // Merged ignorePrivacyMode from matching announceGroup
    expect(adminRule?.ignorePrivacyMode).toBe(true);
    expect(adminRule?.replyTemplates?.["wallet.success"]).toBe("管理余额 {balance} {currency}");
    expect(adminRule?.announcements?.events["session.started"]).toEqual({ on: true, sources: ["page"] });
    expect(adminRule?.announcements?.schedules?.length).toBe(1);

    // Broadcast-only disabled group retains both disabled command role AND announcement subscriptions
    const mutedRule = synthesized.find((r) => r.channel === "onebot:999");
    expect(mutedRule?.role).toBe("disabled");
    expect(mutedRule?.announcements?.events["session.started"]?.on).toBe(true);

    // Legacy knownGroups[].showAdminCommands becomes an explicit admin rule
    const legacyAdmin = synthesized.find((r) => r.channel === "qqbot:G_LEGACY_ADMIN");
    expect(legacyAdmin?.role).toBe("admin");

    // When chatRules is already defined, returns normalized clone unchanged
    const existing: BotChatRule[] = [{ channel: "qqbot:group:G1", role: "player", commandMode: "readonly" }];
    const kept = synthesizeBotChatRulesFromLegacy({
      chatRules: existing,
      replyGroups: [{ id: "old", name: "old", role: "disabled", to: ["*"], templates: {} }],
    });
    expect(kept).toEqual([{ channel: "qqbot:G1", role: "player", commandMode: "readonly" }]);
  });

  it("resolves inbound policy with exact match over *, commandMode overrides, disabledCommands, and unified ignorePrivacyMode", () => {
    const config: BotChatRulesSource = {
      playerCommands: "all",
      replyTemplates: { "wallet.success": "全局 {balance} {currency}" },
      chatRules: [
        {
          channel: "*",
          role: "player" as const,
          commandMode: "readonly" as const,
          disabledCommands: ["table.list" as const],
        },
        {
          channel: "qqbot:G_FULL",
          role: "admin" as const,
          commandMode: "all" as const,
          disabledCommands: ["billing" as const],
          ignorePrivacyMode: true,
          replyTemplates: { "wallet.success": "本群 {balance} {currency}" },
        },
        {
          channel: "qqbot:G_MUTED",
          role: "disabled" as const,
          ignorePrivacyMode: true,
        },
      ],
    };

    const fallback = resolveBotChatPolicy(config, "onebot:42");
    expect(fallback.allowed).toBe(true);
    expect(fallback.role).toBe("player");
    expect(fallback.playerCommands).toBe("readonly");
    expect(fallback.disabledCommands.has("table.list")).toBe(true);
    expect(fallback.templates["wallet.success"]).toBe("全局 {balance} {currency}");

    const exact = resolveBotChatPolicy(config, "qqbot:G_FULL");
    expect(exact.allowed).toBe(true);
    expect(exact.role).toBe("admin");
    expect(exact.playerCommands).toBe("all");
    expect(exact.disabledCommands.has("billing")).toBe(true);
    expect(exact.disabledCommands.has("table.list")).toBe(false);
    expect(exact.ignorePrivacyMode).toBe(true);
    expect(exact.templates["wallet.success"]).toBe("本群 {balance} {currency}");

    const muted = resolveBotChatPolicy(config, "qqbot:G_MUTED");
    expect(muted.allowed).toBe(false);
    expect(muted.role).toBe("disabled");

    // Legacy fallback when chatRules is omitted
    const legacy = resolveBotChatPolicy(
      {
        playerCommands: "readonly",
        replyGroups: [{ id: "g1", name: "g", role: "admin", to: ["qqbot:G1"], templates: {}, ignorePrivacyMode: true }],
      },
      "qqbot:G1",
    );
    expect(legacy.allowed).toBe(true);
    expect(legacy.role).toBe("admin");
    expect(legacy.playerCommands).toBe("readonly");
    expect(legacy.ignorePrivacyMode).toBe(true);
  });

  it("resolves proactive announcement deliveries and scheduled rules (including disabled command channels, excluding wildcard)", () => {
    const config: BotChatRulesSource = {
      chatRules: [
        {
          channel: "*",
          role: "player",
          announcements: {
            events: { "power.changed.on": { on: true, sources: [] } },
            templates: {},
          },
        },
        {
          channel: "qqbot:G_NOTICE",
          role: "disabled",
          ignorePrivacyMode: true,
          announcements: {
            events: {
              "power.changed.on": { on: true, sources: ["relay"] },
              "session.started": { on: false, sources: [] },
            },
            templates: { "announce.power.changed.on.message": "{device} 已开机" },
            schedules: [
              { id: "s1", enabled: true, time: "09:30", text: "早安", weekdays: [1, 2, 3, 4, 5] },
              { id: "s2", enabled: false, time: "22:00", text: "打烊" },
            ],
          },
        },
      ],
    };

    expect(resolveBotAnnouncementDeliveries(config, { key: "power.changed.on", via: "page" })).toEqual([]);

    const deliveries = resolveBotAnnouncementDeliveries(config, { key: "power.changed.on", via: "relay" });
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toMatchObject({
      to: ["qqbot:G_NOTICE"],
      templates: { "announce.power.changed.on.message": "{device} 已开机" },
      ignorePrivacyMode: true,
    });

    const schedules = resolveBotScheduledRules(config);
    expect(schedules).toHaveLength(1);
    expect(schedules[0]).toMatchObject({
      groupId: "chat:qqbot:G_NOTICE",
      to: ["qqbot:G_NOTICE"],
      time: "09:30",
      text: "早安",
    });

    expect(countActiveBotBroadcastChannels(config)).toBe(1);
    expect(
      countActiveBotBroadcastChannels({
        announceGroups: [{ id: "g1", name: "legacy", to: ["onebot:1"], events: {}, templates: {} }],
      }),
    ).toBe(1);
  });

  it("exports and imports chatRules cleanly without credentials and preserves legacy imports", () => {
    const exported = exportBotConfig({
      tokenId: "tok-1",
      playerCommands: "all",
      chatRules: [
        { channel: "*", role: "player", commandMode: "readonly" },
        {
          channel: "qqbot:G_VIP",
          role: "admin",
          commandMode: "all",
          disabledCommands: ["redeem"],
          ignorePrivacyMode: true,
          replyTemplates: { "wallet.success": "VIP {balance} {currency}" },
          announcements: {
            events: { "checkout.settled": { on: true, sources: ["page"] } },
            templates: { "announce.checkout.settled.message": "{player} 结账 {bill}" },
            schedules: [{ id: "daily", enabled: true, time: "12:00", text: "中午好" }],
          },
        },
      ],
    });

    expect(exported.format).toBe(BOT_CONFIG_EXPORT_FORMAT);
    expect(exported.version).toBe(BOT_CONFIG_EXPORT_VERSION);
    expect(exported.settings.chatRules).toHaveLength(2);

    const parsed = parseBotConfigImport(JSON.stringify(exported));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.settings.chatRules).toEqual(exported.settings.chatRules);

    // Rejects unknown event inside chatRules[].announcements
    const badImport = parseBotConfigImport({
      format: BOT_CONFIG_EXPORT_FORMAT,
      version: BOT_CONFIG_EXPORT_VERSION,
      settings: {
        chatRules: [
          {
            channel: "onebot:1",
            role: "player",
            announcements: { events: { "invalid.event.key": { on: true, sources: [] } }, templates: {} },
          },
        ],
      },
    });
    expect(badImport.ok).toBe(false);
  });
});

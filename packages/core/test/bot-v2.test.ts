import { describe, expect, it } from "bun:test";
import {
  baseCommandAccessForPreset,
  BOT_BROADCAST_PRESETS,
  BOT_CONFIG_EXPORT_V2_FORMAT,
  buildBotV2RuntimeSettingsView,
  clampCommandAccess,
  createBroadcastProfileFromPreset,
  createDefaultBotConfigV2,
  exportBotV2Config,
  mergeImportedBotV2Config,
  parseBotConfigV2,
  resolveBotV2AnnouncementDeliveries,
  resolveBotV2ChatPolicy,
  resolveBotV2ScheduledRules,
  upgradeLegacyBotConfigToV2,
  validateBotConfigV2Input,
} from "../src/index.js";

describe("BotConfigV2 domain model", () => {
  it("creates sensible defaults and preset broadcast profiles", () => {
    const cfg = createDefaultBotConfigV2("qq_official");
    expect(cfg.version).toBe(2);
    expect(cfg.connection.adapter).toBe("qq_official");
    expect(cfg.access.defaultRole).toBe("player");
    expect(cfg.access.defaultCommandPreset).toBe("all");
    expect(cfg.access.staffCommands).toBe(true);
    expect(cfg.broadcasts.idleReminderMinutes).toBe(5);

    const ops = createBroadcastProfileFromPreset("ops_alert", "p_ops");
    expect(ops.name).toBe("店员运维与告警");
    expect(ops.events["entry.refused"]?.on).toBe(true);
    expect(ops.events["node.offline"]?.on).toBe(true);
    expect(BOT_BROADCAST_PRESETS.length).toBe(4);
  });

  it("upgrades legacy v1 configs (announceGroups + replyGroups + _legacyEntryPricing) into orthogonal BotConfigV2", () => {
    const upgraded = upgradeLegacyBotConfigToV2({
      adapter: "qq_official",
      playerCommands: "readonly",
      staffCommands: true,
      powerOffStaffOnly: true,
      doorResourceId: "door-1",
      doorPasswordOnEntry: true,
      idleReminderMinutes: 8,
      _legacyEntryPricing: { mode: "plan", targetId: "plan-vip" },
      commandAliases: { login: "入场" },
      replyTemplates: { "login.success": "欢迎" },
      replyGroups: [
        {
          id: "rg1",
          name: "管理群",
          to: ["qqbot:G_ADMIN"],
          role: "admin",
          ignorePrivacyMode: true,
          templates: { "list.success": "管理名单" },
        },
      ],
      announceGroups: [
        {
          id: "ag1",
          name: "机台实况",
          to: ["qqbot:G_PLAYER", "qqbot:G_ADMIN"],
          events: { "power.on.sent": { on: true, sources: ["bot"] } },
          templates: { "announce.power.on.sent": "已开机" },
          schedules: [{ id: "s1", enabled: true, time: "10:00", text: "营业开始" }],
        },
      ],
      qqOfficial: {
        appId: "1020001",
        sandbox: false,
        richMessages: true,
        knownGroups: [{ groupOpenId: "G_OLD_ADMIN", showAdminCommands: true }],
      },
    });

    expect(upgraded.entryPricing).toEqual({ mode: "plan", targetId: "plan-vip" });
    expect(upgraded.door).toEqual({ passwordOnEntry: true, resourceId: "door-1" });
    expect(upgraded.access.defaultRole).toBe("player");
    expect(upgraded.access.defaultCommandPreset).toBe("readonly");
    expect(upgraded.access.staffCommands).toBe(true);
    expect(upgraded.access.defaultCommandPermissions?.off).toBe("staff");
    expect(upgraded.access.chats["qqbot:G_ADMIN"]?.role).toBe("admin");
    expect(upgraded.access.chats["qqbot:G_ADMIN"]?.ignorePrivacy).toBe(true);
    expect(upgraded.access.chats["qqbot:G_ADMIN"]?.broadcastProfileIds).toEqual(["ag1"]);
    expect(upgraded.access.chats["qqbot:G_PLAYER"]?.broadcastProfileIds).toEqual(["ag1"]);
    expect(upgraded.access.chats["qqbot:G_OLD_ADMIN"]?.role).toBe("admin");
    expect(upgraded.commands.chatOverrides?.["qqbot:G_ADMIN"]?.templates?.["list.success"]).toBe("管理名单");
    expect(upgraded.broadcasts.profiles).toHaveLength(1);
    expect(upgraded.broadcasts.profiles[0]?.schedules?.[0]?.time).toBe("10:00");
  });

  it("resolves orthogonal identity + 3-state per-command permissions + selective readonly opening", () => {
    const cfg = parseBotConfigV2({
      version: 2,
      entryPricing: { mode: "resource_group", targetId: null },
      door: { passwordOnEntry: false, resourceId: null },
      connection: { adapter: "koishi" },
      access: {
        defaultRole: "player",
        defaultCommandPreset: "readonly",
        defaultCommandPermissions: { coin: "disabled" },
        staffCommands: true,
        defaultIgnorePrivacy: false,
        chats: {
          "onebot:100": {
            role: "admin",
            commandPreset: "all",
            ignorePrivacy: true,
            commandPermissions: { coin: "all", add: "all" as any },
            entryPricingOverride: { mode: "plan", targetId: "plan-night" },
          },
          "onebot:150": {
            role: "player",
            commandPreset: "readonly",
            // Selectively open `/on` to players inside a readonly group
            commandPermissions: { on: "all" },
          },
          "onebot:200": {
            role: "disabled",
            broadcastProfileIds: ["p1"],
          },
        },
      },
      commands: {
        defaultTemplates: { "list.success": "默认名单" },
        chatOverrides: {
          "onebot:100": { templates: { "list.success": "店员名单" } },
        },
      },
      broadcasts: {
        idleReminderMinutes: 5,
        profiles: [
          {
            id: "p1",
            name: "开机关机",
            enabled: true,
            events: { "power.on.sent": { on: true, sources: [] } },
            templates: { "announce.power.on.sent": "开机啦" },
          },
        ],
      },
    });

    const fallback = resolveBotV2ChatPolicy(cfg, "onebot:999");
    expect(fallback.allowed).toBe(true);
    expect(fallback.role).toBe("player");
    expect(fallback.playerCommands).toBe("readonly");
    expect(fallback.commandAccess.coin).toBe("disabled");
    expect(fallback.commandAccess.login).toBe("staff");
    expect(fallback.commandAccess.wallet).toBe("all");
    expect(fallback.commandAccess.add).toBe("staff");
    expect(fallback.disabledCommands.has("coin")).toBe(true);
    expect(fallback.entryPricing).toEqual({ mode: "resource_group", targetId: null });
    expect(fallback.templates["list.success"]).toBe("默认名单");

    const admin = resolveBotV2ChatPolicy(cfg, "onebot:100");
    expect(admin.allowed).toBe(true);
    expect(admin.role).toBe("admin");
    expect(admin.playerCommands).toBe("all");
    expect(admin.ignorePrivacy).toBe(true);
    expect(admin.commandAccess.coin).toBe("all");
    // staffOnly command `/add` MUST stay clamped to `"staff"` even if raw JSON had `"all"`
    expect(admin.commandAccess.add).toBe("staff");
    expect(admin.disabledCommands.size).toBe(0);
    expect(admin.entryPricing).toEqual({ mode: "plan", targetId: "plan-night" });
    expect(admin.templates["list.success"]).toBe("店员名单");

    // Readonly group with `/on` opened
    const roCustom = resolveBotV2ChatPolicy(cfg, "onebot:150");
    expect(roCustom.commandPreset).toBe("readonly");
    expect(roCustom.commandAccess.on).toBe("all");
    expect(roCustom.commandAccess.login).toBe("staff");
    expect(roCustom.commandAccess.wallet).toBe("all");

    const muted = resolveBotV2ChatPolicy(cfg, "onebot:200");
    expect(muted.allowed).toBe(false);
    expect(muted.role).toBe("disabled");

    // Helper invariants
    expect(baseCommandAccessForPreset("login", "readonly")).toBe("staff");
    expect(baseCommandAccessForPreset("wallet", "readonly")).toBe("all");
    expect(baseCommandAccessForPreset("add", "all")).toBe("staff");
    expect(clampCommandAccess("add", "all")).toBe("staff");
    expect(clampCommandAccess("add", "disabled")).toBe("disabled");

    // Disabled-command chat STILL receives broadcasts it subscribed to!
    const deliveries = resolveBotV2AnnouncementDeliveries(cfg, { key: "power.on.sent", via: "bot" });
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.to).toEqual(["onebot:200"]);
    expect(deliveries[0]?.ignorePrivacyMode).toBe(false);
  });

  it("backwards-compatibly parses early v2 configs using defaultMode, disabledCommands, and powerOffStaffOnly", () => {
    const legacyV2 = parseBotConfigV2({
      version: 2,
      entryPricing: { mode: "none", targetId: null },
      door: { passwordOnEntry: false, resourceId: null },
      connection: { adapter: "koishi" },
      access: {
        defaultMode: "player_readonly",
        defaultIgnorePrivacy: false,
        defaultDisabledCommands: ["coin"],
        chats: {
          "onebot:100": {
            mode: "admin",
            disabledCommands: [],
          },
          "onebot:200": {
            mode: "disabled",
          },
        },
      },
      commands: {
        staffCommands: false,
        powerOffStaffOnly: true,
        defaultTemplates: {},
      },
      broadcasts: { idleReminderMinutes: 5, profiles: [] },
    });

    expect(legacyV2.access.defaultRole).toBe("player");
    expect(legacyV2.access.defaultCommandPreset).toBe("readonly");
    expect(legacyV2.access.staffCommands).toBe(false);
    expect(legacyV2.access.defaultCommandPermissions).toEqual({ coin: "disabled", off: "staff" });
    expect(legacyV2.access.chats["onebot:100"]?.role).toBe("admin");
    expect(legacyV2.access.chats["onebot:100"]?.commandPreset).toBe("all");
    const adminPolicy = resolveBotV2ChatPolicy(legacyV2, "onebot:100");
    expect(adminPolicy.commandAccess.coin).toBe("all");
    expect(adminPolicy.disabledCommands.size).toBe(0);
    expect(legacyV2.access.chats["onebot:200"]?.role).toBe("disabled");
  });

  it("deduplicates broadcast deliveries across overlapping profiles and separates privacy modes", () => {
    const cfg = parseBotConfigV2({
      version: 2,
      entryPricing: { mode: "none", targetId: null },
      door: { passwordOnEntry: false, resourceId: null },
      connection: { adapter: "qq_official", qqOfficial: { appId: "123" } },
      access: {
        defaultRole: "player",
        defaultCommandPreset: "all",
        staffCommands: true,
        defaultIgnorePrivacy: false,
        chats: {
          "qqbot:G1": { broadcastProfileIds: ["p1", "p2"], ignorePrivacy: false },
          "qqbot:G2": { broadcastProfileIds: ["p1"], ignorePrivacy: true },
          "qqbot:G3": { broadcastProfileIds: ["p2"], ignorePrivacy: false },
        },
      },
      commands: { defaultTemplates: {} },
      broadcasts: {
        idleReminderMinutes: 5,
        profiles: [
          {
            id: "p1",
            name: "主方案",
            enabled: true,
            events: { "session.started": { on: true, sources: [] } },
            templates: { "announce.session.started": "P1" },
            schedules: [{ id: "s1", enabled: true, time: "12:00", text: "午间提醒" }],
          },
          {
            id: "p2",
            name: "副方案",
            enabled: true,
            events: { "session.started": { on: true, sources: [] } },
            templates: { "announce.session.started": "P2" },
          },
        ],
      },
    });

    const deliveries = resolveBotV2AnnouncementDeliveries(cfg, { key: "session.started", via: "page" });
    expect(deliveries).toEqual([
      { profileId: "p1", to: ["qqbot:G1"], templates: { "announce.session.started": "P1" }, ignorePrivacyMode: false },
      { profileId: "p1", to: ["qqbot:G2"], templates: { "announce.session.started": "P1" }, ignorePrivacyMode: true },
      { profileId: "p2", to: ["qqbot:G3"], templates: { "announce.session.started": "P2" }, ignorePrivacyMode: false },
    ]);

    const schedules = resolveBotV2ScheduledRules(cfg);
    expect(schedules).toHaveLength(1);
    expect(schedules[0]?.to).toEqual(["qqbot:G1", "qqbot:G2"]);

    const legacyView = buildBotV2RuntimeSettingsView(cfg);
    expect(legacyView.announceGroups).toHaveLength(3);
  });

  it("exports portable v2 JSON without credentials and imports cleanly onto another bot", () => {
    const source = parseBotConfigV2({
      version: 2,
      entryPricing: { mode: "plan", targetId: "plan-1" },
      door: { passwordOnEntry: true, resourceId: "door-a" },
      connection: {
        adapter: "qq_official",
        qqOfficial: { appId: "SECRET_APP_ID", sandbox: true, richMessages: true, welcomeEnabled: false },
      },
      access: {
        defaultRole: "player",
        defaultCommandPreset: "readonly",
        defaultCommandPermissions: { off: "staff", on: "all" },
        staffCommands: true,
        defaultIgnorePrivacy: false,
        chats: { "qqbot:OLD_GROUP": { role: "admin", commandPreset: "all", broadcastProfileIds: ["p_ops"] } },
      },
      commands: {
        aliases: { list: { label: "在店" } },
        defaultTemplates: { "list.success": "自定义" },
      },
      broadcasts: {
        idleReminderMinutes: 10,
        profiles: [createBroadcastProfileFromPreset("ops_alert", "p_ops")],
      },
    });

    const exported = exportBotV2Config(source, { botName: "原 Bot" });
    expect(exported.format).toBe(BOT_CONFIG_EXPORT_V2_FORMAT);
    expect("appId" in (exported.config.connection.qqOfficial ?? {})).toBe(false);
    expect("sandbox" in (exported.config.connection.qqOfficial ?? {})).toBe(false);
    expect(Object.keys(exported.config.access.chats)).toHaveLength(0);
    expect(exported.config.broadcasts.profiles).toHaveLength(1);
    expect(exported.config.access.defaultCommandPermissions).toEqual({ off: "staff", on: "all" });

    const target = createDefaultBotConfigV2("koishi");
    target.access.chats["onebot:999"] = { role: "admin", commandPreset: "all", broadcastProfileIds: ["p_ops"] };
    const { config: merged, summary } = mergeImportedBotV2Config(target, exported);

    expect(merged.connection.adapter).toBe("koishi");
    expect(merged.entryPricing).toEqual({ mode: "plan", targetId: "plan-1" });
    expect(merged.access.defaultCommandPreset).toBe("readonly");
    expect(merged.access.defaultCommandPermissions).toEqual({ off: "staff", on: "all" });
    expect(merged.broadcasts.profiles).toHaveLength(1);
    expect(merged.access.chats["onebot:999"]?.broadcastProfileIds).toEqual(["p_ops"]);
    expect(summary).toEqual({ profiles: 1, aliases: 1, templates: 1, chats: 1 });
  });

  it("imports legacy v1 prism-bot-config settings, preserves qqOfficial.sandbox, and validates schedules/aliases", () => {
    const target = parseBotConfigV2({
      version: 2,
      connection: {
        adapter: "qq_official",
        qqOfficial: { appId: "PROD_APP_ID", sandbox: false, richMessages: true },
      },
    });
    const v1Payload = {
      format: "prism-bot-config",
      version: 1,
      exportedAt: "2026-12-01T00:00:00.000Z",
      settings: {
        playerCommands: "readonly",
        readOnlyNotice: "请扫码使用",
        staffCommands: true,
        powerOffStaffOnly: true,
        doorResourceId: null,
        doorPasswordOnEntry: false,
        idleReminderMinutes: 15,
        replyTemplates: { "wallet.success": "余额 {balance}" },
        replyGroups: [],
        chatRules: [
          {
            channel: "qqbot:OLD_GRP",
            role: "admin",
            commandMode: "all",
          },
        ],
        commandAliases: { list: { label: "在店" } },
        announceGroups: [],
        qqOfficial: {
          sandbox: true,
          richMessages: false,
          welcomeEnabled: false,
          nameDisplayMode: "nickname",
          broadcastQuickActions: false,
          knownGroups: [],
        },
      },
    };

    const { config: imported } = mergeImportedBotV2Config(target, v1Payload);
    expect(imported.connection.adapter).toBe("qq_official");
    expect(imported.connection.qqOfficial?.appId).toBe("PROD_APP_ID");
    expect(imported.connection.qqOfficial?.sandbox).toBe(false);
    expect(imported.connection.qqOfficial?.richMessages).toBe(false);
    expect(imported.connection.qqOfficial?.nameDisplayMode).toBe("nickname");
    expect(imported.access.defaultCommandPreset).toBe("readonly");
    expect(imported.access.defaultCommandPermissions?.off).toBe("staff");
    expect(imported.commands.readOnlyNotice).toBe("请扫码使用");
    expect(imported.commands.aliases?.list?.label).toBe("在店");
    expect(imported.access.chats["qqbot:OLD_GRP"]?.role).toBe("admin");

    const badTime = parseBotConfigV2({
      version: 2,
      broadcasts: {
        idleReminderMinutes: 5,
        profiles: [
          {
            id: "p1",
            name: "测试",
            enabled: true,
            events: {},
            templates: {},
            schedules: [{ id: "s1", enabled: true, time: "25:99", text: "你好" }],
          },
        ],
      },
    });
    expect(validateBotConfigV2Input(badTime)).toContain("HH:MM");

    const missingTimeRaw = {
      version: 2,
      broadcasts: {
        idleReminderMinutes: 5,
        profiles: [
          {
            id: "p1",
            name: "测试",
            enabled: true,
            events: {},
            templates: {},
            schedules: [{ id: "s1", enabled: true, time: "", text: "你好" }],
          },
        ],
      },
    };
    expect(validateBotConfigV2Input(parseBotConfigV2(missingTimeRaw), missingTimeRaw)).toContain("HH:MM");

    const mixedDateWeekdays = parseBotConfigV2({
      version: 2,
      broadcasts: {
        idleReminderMinutes: 5,
        profiles: [
          {
            id: "p1",
            name: "测试",
            enabled: true,
            events: {},
            templates: {},
            schedules: [{ id: "s1", enabled: true, time: "10:00", date: "2026-12-20", weekdays: [1], text: "你好" }],
          },
        ],
      },
    });
    expect(validateBotConfigV2Input(mixedDateWeekdays)).toContain("同时设置");

    const longNotice = parseBotConfigV2({
      version: 2,
      commands: { readOnlyNotice: "a".repeat(301), defaultTemplates: {} },
    });
    expect(validateBotConfigV2Input(longNotice)).toContain("300");
  });
});

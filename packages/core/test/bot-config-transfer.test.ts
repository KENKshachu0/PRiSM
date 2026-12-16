import { describe, expect, it } from "bun:test";
import {
  BOT_CONFIG_EXPORT_FORMAT,
  BOT_CONFIG_EXPORT_VERSION,
  exportBotConfig,
  parseBotConfigImport,
} from "../src/index";

describe("bot-config-transfer", () => {
  it("exports all non-credential bot settings and strips credential fields", () => {
    const exported = exportBotConfig(
      {
        tokenId: "tok-secret-id",
        botToken: "prism_integration_supersecret",
        integrationToken: "prism_integration_another",
        playerCommands: "readonly",
        readOnlyNotice: "请扫码使用",
        staffCommands: false,
        powerOffStaffOnly: true,
        doorResourceId: "door-1",
        doorPasswordOnEntry: true,
        idleReminderMinutes: 15,
        replyTemplates: { "wallet.success": "余额 {balance} {currency}" },
        commandAliases: { login: { label: "上机", aliases: ["进店"] } },
        qqOfficial: {
          appId: "102030405",
          appSecret: "super-secret-qq",
          sandbox: true,
          richMessages: true,
          welcomeEnabled: false,
          nameDisplayMode: "nickname",
          quickActions: ["billing", "wallet"],
          broadcastQuickActions: false,
          knownGroups: [{ groupOpenId: "grp-open-1", name: "测试群", showAdminCommands: true }],
        },
        replyGroups: [
          {
            id: "staff-room",
            name: "店员群",
            role: "admin",
            to: ["onebot:100"],
            templates: { "wallet.success": "店员查余额 {balance} {currency}" },
            ignorePrivacyMode: true,
          },
          {
            id: "muted-room",
            name: "静音群",
            role: "disabled",
            to: ["qqbot:G_MUTED"],
            templates: {},
          },
        ],
        announceGroups: [
          {
            id: "grp-1",
            name: "玩家群",
            to: ["onebot:42"],
            events: { "card.consumed": { on: true, sources: ["relay"] } },
            templates: { "announce.card.consumed.message": "{player} 刷卡了" },
            ignorePrivacyMode: false,
            schedules: [
              {
                id: "sched-1",
                enabled: true,
                time: "10:00",
                additionalTimes: ["18:00"],
                text: "欢迎光临",
                weekdays: [1, 3, 5],
              },
            ],
          },
        ],
      },
      { exportedAt: "2026-12-04T00:00:00.000Z" },
    );

    expect(exported.format).toBe(BOT_CONFIG_EXPORT_FORMAT);
    expect(exported.version).toBe(BOT_CONFIG_EXPORT_VERSION);
    expect(exported.exportedAt).toBe("2026-12-04T00:00:00.000Z");

    const serialized = JSON.stringify(exported);
    expect(serialized).not.toContain("tokenId");
    expect(serialized).not.toContain("tok-secret-id");
    expect(serialized).not.toContain("prism_integration_");
    expect(serialized).not.toContain("botToken");
    expect(serialized).not.toContain("integrationToken");
    expect(serialized).not.toContain("102030405");
    expect(serialized).not.toContain("super-secret-qq");
    expect(serialized).not.toContain("appId");
    expect(serialized).not.toContain("appSecret");

    const imported = parseBotConfigImport(serialized, {
      validDoorResourceIds: new Set(["door-1"]),
    });
    expect(imported.ok).toBe(true);
    if (!imported.ok) return;
    expect(imported.warnings).toEqual([]);
    expect(imported.settings).toEqual(exported.settings);
    expect(imported.settings.replyGroups.map((g) => g.role)).toEqual(["admin", "disabled"]);
  });

  it("ignores credential fields on import and resets missing doorResourceId with warnings", () => {
    const payload = {
      format: BOT_CONFIG_EXPORT_FORMAT,
      version: BOT_CONFIG_EXPORT_VERSION,
      exportedAt: "2026-12-04T00:00:00.000Z",
      botToken: "prism_integration_leaked",
      settings: {
        tokenId: "foreign-token-id",
        playerCommands: "all",
        doorResourceId: "door-from-other-shop",
        idleReminderMinutes: 10,
      },
    };

    const result = parseBotConfigImport(payload, {
      validDoorResourceIds: new Set(["door-local"]),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.settings.doorResourceId).toBeNull();
    expect(result.settings).not.toHaveProperty("tokenId");
    expect(result.settings).not.toHaveProperty("botToken");
    expect(result.warnings.map((w) => w.code)).toEqual(["credentials_ignored", "door_not_found"]);
  });

  it("rejects invalid JSON, wrong format/version, invalid templates, events, and schedules", () => {
    expect(parseBotConfigImport("not json").ok).toBe(false);
    expect(parseBotConfigImport({ format: "prism-shop-data", version: 1, settings: {} }).ok).toBe(false);
    expect(parseBotConfigImport({ format: BOT_CONFIG_EXPORT_FORMAT, version: 99, settings: {} }).ok).toBe(false);
    expect(
      parseBotConfigImport({
        format: BOT_CONFIG_EXPORT_FORMAT,
        version: 1,
        settings: { replyTemplates: { "wallet.success": "{unknownVar}" } },
      }).ok,
    ).toBe(false);
    expect(
      parseBotConfigImport({
        format: BOT_CONFIG_EXPORT_FORMAT,
        version: 1,
        settings: {
          announceGroups: [
            {
              id: "g1",
              name: "群",
              to: ["onebot:1"],
              events: { "no.such.event": { on: true, sources: [] } },
              templates: {},
            },
          ],
        },
      }).ok,
    ).toBe(false);
    expect(
      parseBotConfigImport({
        format: BOT_CONFIG_EXPORT_FORMAT,
        version: 1,
        settings: {
          announceGroups: [
            {
              id: "g1",
              name: "群",
              to: ["onebot:1"],
              events: {},
              templates: {},
              schedules: [
                {
                  id: "s1",
                  enabled: true,
                  time: "10:00",
                  text: "冲突",
                  date: "2026-12-04",
                  weekdays: [1],
                },
              ],
            },
          ],
        },
      }).ok,
    ).toBe(false);
  });
});

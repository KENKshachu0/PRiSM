import { describe, expect, it } from "bun:test";
import type { SystemRepository } from "@prism/core";
import { createSettingsService } from "../src/index";
import { setupEvents } from "./memory-setup";

describe("createSettingsService", () => {
  it("reads and updates structured store settings without exposing raw app setting keys", async () => {
    const system = createMemorySystemRepository();
    const service = createSettingsService({ system, events: setupEvents({ appSetting: system.write }) });

    await expect(service.getSettings()).resolves.toEqual({
      store: {
        name: "PRiSM",
        timeZone: "Asia/Shanghai",
      },
      operations: {
        coinCooldownMs: 60_000,
      },
      homeAssistantConnection: { url: "", token: "" },
      ttLockConnection: {
        baseUrl: "https://cnapi.ttlock.com",
        clientId: "",
        clientSecret: "",
        appAccount: "",
        appPwd: "",
        accessToken: "",
        refreshToken: "",
        accessTokenExpiresAt: null,
        callbackSecret: "",
      },
      registration: { defaultPresentId: null },
      privacyModeEnabled: false,
      playerDisplayNameRule: {
        sources: [
          { provider: "*", scope: "default" },
          { provider: "*", scope: "*" },
        ],
      },
    });

    await expect(
      service.updateSettings({
        store: {
          name: "  音游窝  ",
          timeZone: " Asia/Shanghai ",
        },
        operations: {
          coinCooldownMs: 30_000,
        },
        homeAssistantConnection: {
          url: "http://homeassistant.local:8123",
          token: "test-token-abc",
        },
        registration: { defaultPresentId: "present-welcome" },
      }),
    ).resolves.toEqual({
      store: {
        name: "音游窝",
        timeZone: "Asia/Shanghai",
      },
      operations: {
        coinCooldownMs: 30_000,
      },
      homeAssistantConnection: {
        url: "http://homeassistant.local:8123",
        token: "test-token-abc",
      },
      ttLockConnection: {
        baseUrl: "https://cnapi.ttlock.com",
        clientId: "",
        clientSecret: "",
        appAccount: "",
        appPwd: "",
        accessToken: "",
        refreshToken: "",
        accessTokenExpiresAt: null,
        callbackSecret: "",
      },
      registration: { defaultPresentId: "present-welcome" },
      privacyModeEnabled: false,
      playerDisplayNameRule: {
        sources: [
          { provider: "*", scope: "default" },
          { provider: "*", scope: "*" },
        ],
      },
    });
    await expect(system.getAppSetting("store.profile")).resolves.toEqual({
      name: "音游窝",
      timeZone: "Asia/Shanghai",
    });
    await expect(system.getAppSetting("venue.operations")).resolves.toEqual({
      coinCooldownMs: 30_000,
    });
    await expect(system.getAppSetting("player.registration")).resolves.toEqual({
      defaultPresentId: "present-welcome",
    });

    await expect(
      service.updateSettings({
        store: { name: "音游窝", timeZone: "Asia/Shanghai" },
        operations: { coinCooldownMs: 30_000 },
        homeAssistantConnection: { url: "", token: "" },
        registration: { defaultPresentId: null },
        privacyModeEnabled: true,
        playerDisplayNameRule: {
          sources: [{ provider: "qqbot", scope: "group:GRP_MAIN" }],
        },
      }),
    ).resolves.toMatchObject({
      privacyModeEnabled: true,
      playerDisplayNameRule: {
        sources: [{ provider: "qqbot", scope: "group:GRP_MAIN" }],
      },
    });
    await expect(system.getAppSetting("player.privacy")).resolves.toEqual({ enabled: true });
    await expect(system.getAppSetting("player.display_name_rule")).resolves.toEqual({
      sources: [{ provider: "qqbot", scope: "group:GRP_MAIN" }],
    });
  });

  it("rejects invalid operation settings", async () => {
    const service = createSettingsService({
      system: createMemorySystemRepository(),
      events: setupEvents({}),
    });

    await expect(
      service.updateSettings({
        store: {
          name: "音游窝",
          timeZone: "Asia/Tokyo",
        },
        operations: {
          coinCooldownMs: -1,
        },
        homeAssistantConnection: { url: "", token: "" },
        registration: { defaultPresentId: null },
      }),
    ).rejects.toMatchObject({
      code: "INVALID_COIN_COOLDOWN",
    });
  });
});

function createMemorySystemRepository(): SystemRepository & { write(key: string, value: unknown): void } {
  const settings = new Map<string, unknown>();
  return {
    async hasOwnerStaffUser() {
      return false;
    },
    async saveStaffUser() {},
    async listStaffUsers() {
      return [];
    },
    async findStaffUserByUsername() {
      return null;
    },
    async findStaffUserById() {
      return null;
    },
    async saveAdminSession() {},
    async findAdminSessionByTokenHash() {
      return null;
    },
    async revokeAdminSession() {},
    async saveApiToken() {},
    async listApiTokens() {
      return [];
    },
    async findActiveApiTokenByHash() {
      return null;
    },
    // Where the events a test commits keep what they write.
    write(key: string, value: unknown) {
      settings.set(key, value);
    },
    async getAppSetting<T = unknown>(key: string): Promise<T | null> {
      return (settings.get(key) as T | undefined) ?? null;
    },
    async listAppSettings() {
      return [...settings.entries()].map(([key, value]) => ({
        key,
        value,
        updatedAt: new Date("2026-06-08T10:00:00.000Z"),
      }));
    },
  };
}

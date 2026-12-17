import {
  DEFAULT_PLAYER_DISPLAY_NAME_RULE,
  PLAYER_DISPLAY_NAME_RULE_KEY,
  PrismDomainError,
  normalizePlayerDisplayNameRule,
  type PlayerDisplayNameRule,
  type ShopEventStore,
  type SystemRepository,
} from "@prism/core";
import { appSettingEffects, appSettingTitle, commitSetupEdit } from "./config-commit";

export type HomeAssistantConnectionConfig = {
  url: string;
  token: string;
};

export type TTLockConnectionConfig = {
  baseUrl: string;
  clientId: string;
  clientSecret: string;
  appAccount: string;
  appPwd: string;
  accessToken: string;
  refreshToken: string;
  accessTokenExpiresAt?: number | null;
  callbackSecret?: string;
};

export type PlayerRegistrationSettings = {
  defaultPresentId: string | null;
};

export type StoreSettings = {
  store: {
    name: string;
    timeZone: string;
  };
  operations: {
    coinCooldownMs: number;
  };
  homeAssistantConnection: HomeAssistantConnectionConfig;
  ttLockConnection?: TTLockConnectionConfig;
  registration: PlayerRegistrationSettings;
  privacyModeEnabled?: boolean;
  playerDisplayNameRule?: PlayerDisplayNameRule;
};

export type SettingsServiceDependencies = {
  system: SystemRepository;
  events: ShopEventStore;
  /** On the platform the shop editor owns the name, coordinates and time zone together. */
  managedStore?: StoreSettings["store"];
  now?: () => Date;
};

/** What these settings read while the shop keeps no row for them. */
const UNSET_STORE = { name: "PRiSM", timeZone: "Asia/Shanghai" };
const UNSET_OPERATIONS = { coinCooldownMs: 60_000 };

export function createSettingsService(dependencies: SettingsServiceDependencies) {
  return {
    async getSettings(): Promise<StoreSettings> {
      const settings = new Map(
        (await dependencies.system.listAppSettings()).map((setting) => [setting.key, setting.value]),
      );
      const store = settings.get("store.profile") as Partial<StoreSettings["store"]> | undefined;
      const operations = settings.get("venue.operations") as Partial<StoreSettings["operations"]> | undefined;
      const haConnection = settings.get("devices.homeassistant_connection") as Partial<HomeAssistantConnectionConfig> | undefined;
      const ttLockConnection = settings.get("devices.ttlock_connection");
      const registration = settings.get("player.registration");
      const privacy = settings.get("player.privacy");
      const displayNameRule = settings.get(PLAYER_DISPLAY_NAME_RULE_KEY);

      return {
        store: dependencies.managedStore ?? {
          name: typeof store?.name === "string" && store.name.trim() ? store.name : UNSET_STORE.name,
          timeZone: typeof store?.timeZone === "string" && store.timeZone.trim() ? store.timeZone : UNSET_STORE.timeZone,
        },
        operations: {
          coinCooldownMs: normalizeNonNegativeInteger(operations?.coinCooldownMs, UNSET_OPERATIONS.coinCooldownMs),
        },
        homeAssistantConnection: {
          url: typeof haConnection?.url === "string" ? haConnection.url : "",
          token: typeof haConnection?.token === "string" ? haConnection.token : "",
        },
        ttLockConnection: normalizeTTLockConnectionConfig(ttLockConnection),
        registration: normalizeRegistrationSettings(registration),
        privacyModeEnabled: normalizePrivacyModeEnabled(privacy),
        playerDisplayNameRule: normalizePlayerDisplayNameRule(displayNameRule),
      };
    },

    async updateSettings(input: StoreSettings, asked: { staffId?: string | null } = {}): Promise<StoreSettings> {
      const next = normalizeSettings({ ...input, store: dependencies.managedStore ?? input.store });
      const haConnection: HomeAssistantConnectionConfig = {
        url: typeof input.homeAssistantConnection?.url === "string" ? input.homeAssistantConnection.url.trim() : "",
        token: typeof input.homeAssistantConnection?.token === "string" ? input.homeAssistantConnection.token.trim() : "",
      };
      const ttLockConnection = normalizeTTLockConnectionConfig(
        input.ttLockConnection === undefined
          ? await dependencies.system.getAppSetting("devices.ttlock_connection")
          : input.ttLockConnection,
      );
      const registration = normalizeRegistrationSettings(
        input.registration === undefined
          ? await dependencies.system.getAppSetting("player.registration")
          : input.registration,
      );
      if (input.privacyModeEnabled !== undefined && typeof input.privacyModeEnabled !== "boolean") {
        throw new PrismDomainError("Privacy mode setting must be a boolean.", "INVALID_PRIVACY_MODE_SETTING");
      }
      const privacyModeEnabled = input.privacyModeEnabled === undefined
        ? normalizePrivacyModeEnabled(await dependencies.system.getAppSetting("player.privacy"))
        : input.privacyModeEnabled;
      const playerDisplayNameRule = input.playerDisplayNameRule === undefined
        ? normalizePlayerDisplayNameRule(await dependencies.system.getAppSetting(PLAYER_DISPLAY_NAME_RULE_KEY))
        : normalizePlayerDisplayNameRule(input.playerDisplayNameRule);

      const settings = [
        ...(dependencies.managedStore ? [] : [{ key: "store.profile", value: next.store, unset: UNSET_STORE }]),
        { key: "venue.operations", value: next.operations, unset: UNSET_OPERATIONS },
        { key: "devices.homeassistant_connection", value: haConnection, unset: { url: "", token: "" } },
        { key: "devices.ttlock_connection", value: ttLockConnection, unset: normalizeTTLockConnectionConfig(undefined) },
        { key: "player.registration", value: registration, unset: normalizeRegistrationSettings(undefined) },
        { key: "player.privacy", value: { enabled: privacyModeEnabled }, unset: { enabled: false } },
        { key: PLAYER_DISPLAY_NAME_RULE_KEY, value: playerDisplayNameRule, unset: DEFAULT_PLAYER_DISPLAY_NAME_RULE },
      ];
      const effects = await appSettingEffects(dependencies.system, settings);
      if (effects.length) {
        await commitSetupEdit(dependencies, { name: "settings.updated", title: appSettingTitle(effects), staffId: asked.staffId }, ...effects);
      }
      return {
        ...next,
        homeAssistantConnection: haConnection,
        ttLockConnection,
        registration,
        privacyModeEnabled,
        playerDisplayNameRule,
      };
    },
  };
}

function normalizeSettings(input: StoreSettings): StoreSettings {
  const name = input.store.name.trim();
  const timeZone = input.store.timeZone.trim();
  const coinCooldownMs = input.operations.coinCooldownMs;
  if (!name) {
    throw new PrismDomainError("Store name is required.", "STORE_NAME_REQUIRED");
  }
  if (!timeZone) {
    throw new PrismDomainError("Store time zone is required.", "STORE_TIME_ZONE_REQUIRED");
  }
  if (!Number.isInteger(coinCooldownMs) || coinCooldownMs < 0) {
    throw new PrismDomainError("Coin cooldown must be a non-negative integer.", "INVALID_COIN_COOLDOWN");
  }
  return {
    store: {
      name,
      timeZone,
    },
    operations: {
      coinCooldownMs,
    },
    homeAssistantConnection: input.homeAssistantConnection,
    ttLockConnection: input.ttLockConnection,
    registration: normalizeRegistrationSettings(input.registration),
  };
}

function normalizeRegistrationSettings(value: unknown): PlayerRegistrationSettings {
  if (!isRecord(value)) return { defaultPresentId: null };
  const defaultPresentId = value.defaultPresentId;
  return {
    defaultPresentId: typeof defaultPresentId === "string" && defaultPresentId.trim()
      ? defaultPresentId.trim()
      : null,
  };
}

function normalizePrivacyModeEnabled(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return value.enabled === true;
}

export const DEFAULT_TTLOCK_BASE_URL = "https://cnapi.ttlock.com";

export const TTLOCK_BASE_URL_PRESETS = [
  { label: "中国大陆", url: "https://cnapi.ttlock.com" },
  { label: "国际版", url: "https://api.ttlock.com" },
] as const;

export function normalizeTTLockConnectionConfig(value: unknown): TTLockConnectionConfig {
  const record = isRecord(value) ? value : {};
  const numberValue = record.accessTokenExpiresAt;
  return {
    baseUrl: typeof record.baseUrl === "string" && record.baseUrl.trim()
      ? record.baseUrl.trim().replace(/\/+$/, "")
      : DEFAULT_TTLOCK_BASE_URL,
    clientId: optionalString(record.clientId),
    clientSecret: optionalString(record.clientSecret),
    appAccount: optionalString(record.appAccount),
    appPwd: optionalString(record.appPwd),
    accessToken: optionalString(record.accessToken),
    refreshToken: optionalString(record.refreshToken),
    accessTokenExpiresAt: typeof numberValue === "number" && Number.isFinite(numberValue)
      ? numberValue
      : null,
    callbackSecret: optionalString(record.callbackSecret),
  };
}

function optionalString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeNonNegativeInteger(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    return fallback;
  }
  return value;
}

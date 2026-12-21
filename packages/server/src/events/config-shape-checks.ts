/**
 * Checks the shapes the log keeps JSON by (`@prism/core`, `config-shapes.ts`) against what this server reads and writes: a
 * key added to a schema or a setting's type and not said there does not compile. Types only; nothing here runs.
 */
import type {
  HomeAssistantConnectionConfig, PlayerRegistrationSettings, StoreSettings, TTLockConnectionConfig,
} from "@prism/application";
import {
  capabilityShapes,
  haConnectionRule,
  locationRule,
  nodeShape,
  settingRules,
  shopBotShape,
  type BotConfigV2,
  type PlatformBindingPolicy,
  type PlayerDisplayNameRule,
  type Rule,
  type Shape,
  type ShopBotChatsSettings,
} from "@prism/core";
import type { z } from "zod";
import type { HinataNodeConfig, IotNodeConfig, LauncherNodeConfig } from "../hardware/node-protocol.js";
import type {
  BotConfig, CapabilityId, CoinConfig, DoorConfig, HaEntityConfig, HinataConfig, HostConfig, IotConfig, KeysConfig, ShopConfig, TableConfig,
} from "../resources/capabilities/catalog.js";
import type { StoredHaConnection } from "../resources/capabilities/ha-connections.js";
import type { IdleSettings } from "../resources/capabilities/idle-power.js";
import type { ShopLocationSettings } from "../resources/location.js";
import type { ProofRecipients } from "../resources/proof-verification.js";
import type { RechargeChannel } from "../resources/recharge-channels.js";
import type { ShopModel } from "../resources/shop-model.js";

/** An older Home Assistant binding keeps more than these; what is not named here is masked. */
type HaEntity = Pick<HaEntityConfig, "connectionId" | "entityId">;

/** The settings each capability stores. A new capability needs its line here, and so its shape. */
type CapabilitySettings = {
  power: HaEntity;
  climate: HaEntity;
  hinata_io: HinataConfig;
  keys: KeysConfig;
  coin: CoinConfig;
  host: HostConfig;
  iot: IotConfig;
  door: DoorConfig;
  table: TableConfig;
  bot: BotConfig;
  shop: ShopConfig;
};

/** What each setting a shop keeps under a key holds. */
type SettingValues = {
  "store.profile": StoreSettings["store"] & { manualTimeZone?: boolean };
  /** Shops set up before times were kept in UTC have the zone here too. */
  "venue.operations": StoreSettings["operations"] & { timeZone?: string };
  "devices.homeassistant_connection": HomeAssistantConnectionConfig;
  "devices.ttlock_connection": TTLockConnectionConfig;
  "devices.ha_watcher_limit": { count: number };
  "devices.idle_power": IdleSettings;
  "player.registration": PlayerRegistrationSettings;
  "player.privacy": { enabled: boolean };
  "player.binding_policy": PlatformBindingPolicy;
  "player.display_name_rule": PlayerDisplayNameRule;
  "cashier.settings": { enabled: boolean; resourceId?: string | null };
  "reports.settings": { stayCapHours: number };
  "ai.model": ShopModel;
  "store.proof_recipients": ProofRecipients;
  "store.proof_verification": boolean;
  "store.recharge_channels": RechargeChannel[];
  "store.payment_qr_links": string[];
  "bot.chats": ShopBotChatsSettings;
};

capabilityShapes satisfies { [Id in CapabilityId]: Shape<CapabilitySettings[Id]> };
nodeShape satisfies Shape<HinataNodeConfig | LauncherNodeConfig | IotNodeConfig>;
shopBotShape satisfies Shape<BotConfigV2>;
// A rule with no type to check it against does not compile either.
settingRules satisfies { [Key in keyof typeof settingRules]: Rule<SettingValues[Key]> } satisfies Record<keyof SettingValues, unknown>;
haConnectionRule satisfies Rule<StoredHaConnection>;
locationRule satisfies Rule<ShopLocationSettings>;

/**
 * What the log keeps inside the JSON columns of the shop's setup. Every key says so itself, in the same rules effects are
 * declared in, and a key with no rule is said only as `***`: a credential nobody declared stays out of the log. The server
 * checks all of these against its own schemas (`server/src/events/config-shape-checks.ts`), so a key added there and not
 * here does not compile.
 */
import type { ConfigEntity } from "./config-changes";
import type { LooseRule } from "./effects/shape";

const show = { log: "show" } as const;
const mask = { log: "mask" } as const;
const omit = { log: "omit" } as const;

const asset = { assetType: show, assetCode: show, quantity: show } as const;
const button = { id: show, name: show, mode: show, key: show, nodeId: show, pin: show, pulseMs: show, activeLow: show } as const;
const wording = { id: show, name: show, to: show, templates: show, buttons: show, ignorePrivacyMode: show } as const;
const haEntity = { connectionId: show, entityId: show } as const;

/** The settings of each capability. */
export const capabilityShapes = {
  power: haEntity,
  climate: haEntity,
  hinata_io: {
    transport: show,
    keys: { log: "show", each: { id: show, name: show, key: show } },
    nodeId: show,
    channel: mask,
  },
  keys: { buttons: { log: "show", each: button } },
  coin: {
    keyId: show, cap: show, afterSwipe: show, feedbackNodeId: show, feedbackPin: show, feedbackEdge: show,
    feedbackDebounceMs: show, feedbackSignal: show,
  },
  host: {
    nodeId: show,
    defaultProgram: show,
    programs: {
      log: "show",
      each: {
        name: show, path: show, title: show, controls: show,
        access: { log: "show", fields: { mode: show, groupIds: show } },
        dataDirs: show,
      },
    },
    allowedRoots: show,
    updateSource: { log: "show", fields: { mode: show, prefix: show, manifestUrl: show } },
  },
  iot: { nodeId: show, haWatch: show, ble: { log: "show", fields: { enabled: show, beaconId: show, txPower: show, rssiThreshold: show } } },
  door: { lockId: show },
  table: { pricingConfigIds: show, startWhen: show },
  bot: {
    adapter: show,
    replyTemplates: show,
    replyButtons: show,
    replyGroups: { log: "show", each: { ...wording, role: show } },
    chatRules: {
      log: "show",
      each: {
        channel: show,
        role: show,
        commandMode: show,
        disabledCommands: show,
        ignorePrivacyMode: show,
        replyTemplates: show,
        replyButtons: show,
        announcements: {
          log: "show",
          fields: {
            events: show,
            templates: show,
            buttons: show,
            schedules: {
              log: "show",
              each: { id: show, enabled: show, time: show, additionalTimes: show, text: show, date: show, weekdays: show },
            },
          },
        },
      },
    },
    tokenId: show,
    playerCommands: show,
    readOnlyNotice: show,
    staffCommands: show,
    powerOffStaffOnly: show,
    doorResourceId: show,
    doorPasswordOnEntry: show,
    announceGroups: {
      log: "show",
      each: {
        ...wording,
        events: show,
        schedules: {
          log: "show",
          each: { id: show, enabled: show, time: show, additionalTimes: show, text: show, date: show, weekdays: show },
        },
      },
    },
    idleReminderMinutes: show,
    commandAliases: show,
    qqOfficial: {
      log: "show",
      fields: {
        appId: show,
        sandbox: show,
        richMessages: show,
        welcomeEnabled: show,
        nameDisplayMode: show,
        quickActions: show,
        broadcastQuickActions: show,
        knownGroups: {
          log: "show",
          each: { groupOpenId: show, name: show, showAdminCommands: show },
        },
      },
    },
  },
  shop: {
    products: {
      log: "show",
      each: {
        id: show, name: show,
        costs: { log: "show", each: asset },
        delivery: { log: "show", fields: { kind: show, instructions: show, assets: { log: "show", each: asset } } },
      },
    },
  },
} as const;

/** The settings of a hardware node, whichever kind it is. */
export const nodeShape = {
  haWatch: show,
  ble: { log: "show", fields: { enabled: show, beaconId: show, txPower: show } },
} as const;

/** The settings of a standalone shop bot (`shop_bots.config_json`). */
export const shopBotShape = {
  version: show,
  entryPricing: { log: "show", fields: { mode: show, targetId: show } },
  door: { log: "show", fields: { passwordOnEntry: show, resourceId: show } },
  connection: {
    log: "show",
    fields: {
      adapter: show,
      qqOfficial: {
        log: "show",
        fields: {
          appId: show,
          sandbox: show,
          richMessages: show,
          welcomeEnabled: show,
          nameDisplayMode: show,
          quickActions: show,
          broadcastQuickActions: show,
        },
      },
    },
  },
  access: {
    log: "show",
    fields: {
      defaultRole: show,
      defaultCommandPreset: show,
      defaultCommandPermissions: show,
      staffCommands: show,
      defaultIgnorePrivacy: show,
      chats: show,
    },
  },
  commands: {
    log: "show",
    fields: {
      readOnlyNotice: show,
      aliases: show,
      defaultTemplates: show,
      defaultButtons: show,
      chatOverrides: show,
    },
  },
  broadcasts: {
    log: "show",
    fields: {
      idleReminderMinutes: show,
      profiles: {
        log: "show",
        each: {
          id: show,
          name: show,
          enabled: show,
          events: show,
          templates: show,
          buttons: show,
          schedules: {
            log: "show",
            each: { id: show, enabled: show, time: show, additionalTimes: show, text: show, date: show, weekdays: show },
          },
        },
      },
    },
  },
} as const;

/** The value of each setting a shop keeps under a key. */
export const settingRules = {
  "store.profile": { log: "show", fields: { name: show, timeZone: show, manualTimeZone: show } },
  "venue.operations": { log: "show", fields: { coinCooldownMs: show, timeZone: show } },
  "devices.homeassistant_connection": { log: "show", fields: { url: show, token: mask } },
  "devices.ttlock_connection": {
    log: "show",
    fields: {
      baseUrl: show, clientId: show, appAccount: show, accessTokenExpiresAt: show,
      clientSecret: mask, appPwd: mask, accessToken: mask, refreshToken: mask, callbackSecret: mask,
    },
  },
  "devices.ha_watcher_limit": { log: "show", fields: { count: show } },
  "devices.idle_power": {
    log: "show",
    fields: {
      shopEmpty: { log: "show", fields: { enabled: show, minutes: show } },
      device: { log: "show", fields: { enabled: show, minutes: show, whileOccupied: show } },
      keepMinutes: show,
      devices: show,
    },
  },
  "player.registration": { log: "show", fields: { defaultPresentId: show } },
  "player.privacy": { log: "show", fields: { enabled: show } },
  "player.binding_policy": { log: "show", fields: { providers: show, mode: show } },
  "player.display_name_rule": {
    log: "show",
    fields: {
      sources: { log: "show", each: { provider: show, scope: show } },
    },
  },
  "cashier.settings": { log: "show", fields: { enabled: show, resourceId: show } },
  "reports.settings": { log: "show", fields: { stayCapHours: show } },
  "ai.model": { log: "show", fields: { endpoint: show, model: show, apiKey: mask, maxTokens: show, contextWindow: show } },
  "store.proof_recipients": { log: "show", fields: { keywords: show } },
  "store.proof_verification": show,
  "store.recharge_channels": { log: "show", each: { label: show, url: show } },
  "store.payment_qr_links": show,
  "bot.chats": { log: "show", fields: { chats: { log: "show", each: { channel: show, name: show } } } },
} as const;

/** A Home Assistant connection, kept as a setting of its own for each. */
export const haConnectionRule = {
  log: "show",
  fields: {
    id: omit, url: show, internalUrl: show, token: mask, readToken: mask, readUserId: show, readAccess: show,
    readError: show, updatedAt: omit,
  },
} as const;

/** Where each resource asks a player to be. */
export const locationRule = { log: "show", fields: { rssiThreshold: show, resources: show } } as const;

type RowKey = Readonly<Record<string, string>> | undefined;

const declared: Partial<Record<ConfigEntity, (key: RowKey) => LooseRule | undefined>> = {
  capability: (key) => {
    const fields = (capabilityShapes as Readonly<Record<string, LooseRule["fields"]>>)[key?.capability ?? ""];
    return fields && { log: "show", fields };
  },
  node: () => ({ log: "show", fields: nodeShape }),
  shop_bot: () => ({ log: "show", fields: shopBotShape }),
  shop_setting: (key) => (settingRules as Readonly<Record<string, LooseRule>>)[key?.key ?? ""],
  ha_connection: () => haConnectionRule,
  location_settings: () => locationRule,
};

/** The rule a row's declared JSON column goes by; none when nothing is declared for this row, which masks it all. */
export const configRule = (entity: ConfigEntity, key: RowKey): LooseRule | undefined => declared[entity]?.(key);

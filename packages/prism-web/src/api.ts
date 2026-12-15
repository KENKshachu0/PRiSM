import type { ShopPermission } from "@prism/core";
import { activeLocale, rememberPlayerText } from "./i18n";
import { PlayerReadCache, subscribeRead } from "./player-read-cache";
import { pageReport } from "./ui/page-report";
import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
} from "@simplewebauthn/browser";

export type User = {
  id: string;
  username: string;
  displayName: string;
  role: "user" | "admin";
  hasShops?: boolean;
};

export type McpPermission =
  | "read:players"
  | "read:billing"
  | "read:reports"
  | "read:resources"
  | "manage:authorizations"
  | "write:players"
  | "write:sessions"
  | "write:billing"
  | "write:resources"
  | "write:devices";

export type McpPermissionRisk = "low" | "medium" | "high" | "critical";

export type McpPermissionDefinition = {
  id: McpPermission;
  group: "read" | "write";
  requiredScope: "prism:read" | "prism:write";
  risk: McpPermissionRisk;
  title: { zh: string; en: string };
  description: { zh: string; en: string };
  tools: string[];
};

export type McpAuthorizationStatus =
  | "active"
  | "renewable"
  | "expired"
  | "revoked";

export type McpAuthorizedShop = {
  id: string;
  publicId: string;
  name: string;
  staffRole: "owner" | "manager" | "viewer" | null;
  canWrite: boolean;
};

export type AccessibleMcpShop = {
  id: string;
  publicId: string;
  name: string;
  timeZone: string;
  staffRole: "owner" | "manager" | "viewer";
  canWrite: boolean;
};

export type McpAuthorizationSession = {
  id: string;
  clientId: string;
  clientName: string;
  shopIds: string[];
  shops: McpAuthorizedShop[];
  redirectUri: string;
  requestedScope: string;
  scope: string;
  permissions: McpPermission[];
  offlineAccessRequested: boolean;
  offlineAccessEnabled: boolean;
  status: McpAuthorizationStatus;
  accessActive: boolean;
  refreshActive: boolean;
  accessExpiresAt: string | null;
  refreshExpiresAt: string | null;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
  lastUsedAt: string | null;
  lastRefreshedAt: string | null;
  revokedAt: string | null;
  revokedReason: string | null;
  userAgent: string | null;
  canWrite: boolean;
  hasAccessibleShop: boolean;
};

export type Card = {
  id: string;
  label: string;
  cardType: string;
  accessCode: string;
  source: string;
  disabledAt?: string | null;
};

export type Shop = {
  id: string;
  publicId: string;
  name: string;
  timeZone?: string;
  heroUrl?: string | null;
  latitude: number;
  longitude: number;
  radius_meters?: number;
  radiusMeters?: number;
};

/**
 * One entry of a device's log. `request`/`result` are an action the platform
 * asked for and its outcome (paired by `operationId`), `signal` is something
 * the machine reported, `change` is a state that moved.
 */
/**
 * One thing a bot listens for: when any of `events` happens, having come from
 * one of `sources` (anywhere, when empty), it is said at every destination in
 * `to` (a group or a person, as the bot addresses it) and, with `staff`, to
 * each staff member privately.
 */
export type { AnnouncementGroup } from "@prism/core";

export type DeviceEventChannel = "page" | "merchant" | "bot" | "api" | "relay" | "ha" | "system";

export type DeviceEvent = {
  id: string;
  /** The resource it happened to, when that is not the one whose history this is. */
  device?: { id: string; name: string | null } | null;
  /** Whom it was about: the player who asked, or the one staff acted for. */
  player?: { id: string; name: string | null } | null;
  /** The staff member who triggered or handled the operation, when applicable. */
  staff?: { id: string; name: string | null } | null;
  /**
   * Where it came into the platform; `resource` names the shop's own resource
   * it came through (a bot), when that is not the one whose history this is.
   * Null for an event recorded before events said so.
   */
  via?: { channel: DeviceEventChannel; resource: { id: string; name: string | null } | null } | null;
  capability: string;
  kind: "request" | "result" | "signal" | "change";
  /** Action, signal or state name, e.g. `power.on`, `card.consumed`, `link`. */
  name: string;
  origin: "platform" | "device" | "observer";
  operationId: string | null;
  parentOperationId: string | null;
  at: string;
  payload: Record<string, unknown>;
  /** Self-declared human-readable title and detail lines emitted by the server. */
  display?: import("@prism/core").EventDisplayDescription;
  /** Self-declared human-readable effect descriptions emitted by the server. */
  effects?: import("@prism/core").EffectDescription[];
};

/** Who is on a resource now, as the resources page shows it. */
export type ResourceOccupancyView = {
  resourceId: string;
  capacity: number;
  /** The capability that decides who is on it, e.g. `hinata_io` or `table`. */
  source: string;
  /** `billing`: the player has a bill running at the shop; a seat can be held before one starts. */
  occupants: Array<{ playerId: string; displayName: string | null; startedAt: string; lastSeenAt: string; expiresAt: string | null; billing?: boolean }>;
};

/** One stay on a resource, newest first in the history. */
export type OccupancyHistoryEntry = {
  id: string;
  playerId: string;
  displayName: string | null;
  source: string;
  startedAt: string;
  lastSeenAt: string;
  endedAt: string | null;
  endReason: "timeout" | "replaced" | "left" | "billing_ended" | null;
};

export type ShopAsset = { assetType: string; assetCode: string; quantity: number };
export type ShopProduct = { id: string; name: string; costs: ShopAsset[]; delivery: { kind: "physical"; instructions: string } | { kind: "virtual"; assets: ShopAsset[] } };
export type Resource = {
  shop?: { products: ShopProduct[] } | null;
  /** What the kiosk has left of the products it counts, by product id. */
  shopStock?: Record<string, number> | null;
  /** `startWhen`: the game plan starts once the table is full (`full`, the default) or as each player sits down (`seated`). */
  table?: { capacity: number; pricingConfigIds: string[]; startWhen?: "full" | "seated" } | null;
  /** How many people can use it at once; 0 for one nobody occupies. A table's is its size. */
  capacity?: number;
  /** How long someone counts as on it after the last sign of them; also its idle time. */
  occupancyMinutes?: number;
  /** Actions this device can perform now, tagged with their capability. */
  actions?: { name: string; capability: string }[];
  coinAfterSwipe: boolean;
  /** Most credits a platform coin may leave on the cabinet (direct connection); null for no limit. */
  coinCap?: number | null;
  /** What a direct IO last reported: version, reader count, credits on the cabinet. Null for any other device. */
  io?: { version: string | null; readers: number | null; credit: number | null } | null;
  hasHinata: boolean;
  kind: "machine" | "door";
  hinataUrl: string | null;
  /** `connectionId` names the shop Home Assistant; null for a binding not yet moved onto one. */
  homeAssistant: { connectionId?: string | null; url: string; entityId: string } | null;
  /** A Home Assistant `climate.*` entity, such as an air conditioner. */
  climate?: { connectionId?: string | null; url: string; entityId: string } | null;
  ttlockLockId: number | null;
  /** Cached TTLock cloud/webhook state (`door/summary` in device_state). */
  door?: DoorSummary | null;
  /** Unified cabinet buttons (`keys` capability): keyboard (Launcher/IO) or GPIO pulse (IoT). */
  hasKeys?: boolean;
  keys?: ResourceButton[];
  /**
   * The resource's coin, a capability of its own: picks one button in `keys`,
   * plus direct-IO credit limit/auto-coin and optional GPIO hardware feedback.
   */
  coin?: ResourceCoinConfig | null;
  coinKeyId?: string | null;
  coinKey: number;
  coinEnabled?: boolean;
  /** Host launcher capability (`host`). */
  host?: HostConfig | null;
  hasHostToken?: boolean;
  hostWsUrl?: string | null;
  hostOnline?: boolean | null;
  hostVersion?: string | null;
  hostProgram?: string | null;
  /** Hardware-agnostic IoT controller capability (`iot`). */
  iot?: IotConfig | null;
  hasIotToken?: boolean;
  iotWsUrl?: string | null;
  iotOnline?: boolean | null;
  iotVersion?: string | null;
  iotModel?: string | null;
  iotBindings?: ShopNodeBinding[];
  /** Whether this resource has a player-facing QR / NFC link. */
  hasLink?: boolean;
  /** Resource-level location verification override. */
  locationOverride?: ResourceLocationOverride;
  /** Explicit `shop_nodes.id` when HINATA IO uses direct mode. */
  hinataNodeId?: string | null;
  id: string;
  publicId: string;
  shopId: string;
  shopPublicId: string;
  name: string;
  aliases: string[];
  enabled: boolean | number;
  hasPassword?: boolean | number;
  /** "embedded" means the machine connects straight to this platform. */
  relayConnection?: "external" | "embedded";
  /** Whether a device token exists. The token itself is only returned on mint. */
  hasRelayToken?: boolean;
  /** The `[aimeio] serverUrl` value to paste into the machine's INI. */
  relayUrl?: string | null;
  /** null means the state could not be determined, not necessarily offline. */
  relayOnline?: boolean | null;
  /** The connected IO still encrypts payloads, which embedded mode cannot read. */
  relayE2ee?: boolean | null;
  /** A shop bot's settings; null for a resource that is not a bot. Its token is only shown when issued. */
  bot?: BotSettings | null;
  /** Whether the bot has an active credential, as a device has a relay token. */
  hasBotToken?: boolean;
  /** First authenticated use of the current bot credential, not its live connection status. */
  botLastUsedAt?: string | null;
  /** A current authenticated Bot WebSocket; null when the hub cannot be queried. */
  botOnline?: boolean | null;
  /** Whether a QQ Official Bot Webhook secret is stored for this bot resource. */
  hasQqOfficialSecret?: boolean;
  /** The HTTPS Webhook callback URL to paste into QQ Open Platform when `bot.qqOfficial` is set. */
  qqOfficialWebhookUrl?: string | null;
  /** The group whose default plan this resource bills; "default" for the shop's default group. */
  resourceGroupId?: string;
  /** A plan of its own that replaces the group's; null to follow the group. */
  pricingConfigOverrideId?: string | null;
};

export type NodeKind = "hinata_io" | "launcher" | "iot";

export type IotNodeConfig = {
  haWatch: boolean;
  ble: { enabled: boolean; beaconId: number | null; txPower: number };
};

export type ShopNodeBinding = {
  deviceId: string;
  deviceName: string;
  capability: string;
  pin?: number;
  direction?: "output" | "input";
  signal?: string;
  label?: string;
};

export type ShopNode = {
  id: string;
  shopId: string;
  kind: NodeKind;
  name: string;
  enabled: boolean;
  channel: string;
  hasToken: boolean;
  wsUrl: string;
  config: Record<string, unknown>;
  online: boolean | null;
  version: string | null;
  model: string | null;
  program: string | null;
  e2ee: boolean;
  bindings: ShopNodeBinding[];
  createdAt: string;
  updatedAt: string;
};

export type ShopBeacon = {
  nodeId: string;
  nodeName: string;
  resourceId: string | null;
  beaconId: number;
  txPower: number;
  rssiThreshold: number;
  online: boolean;
};

export type ShopLocationMode = "gps" | "ble";
export type ResourceLocationMode = "inherit" | "require" | "none";

export function normalizeResourceLocationMode(mode: string | undefined | null): ResourceLocationMode {
  if (mode === "none") return "none";
  if (mode === "require" || mode === "ble" || mode === "gps") return "require";
  return "inherit";
}

export type ResourceLocationOverride = {
  mode: ResourceLocationMode;
  beaconNodeId?: string | null;
  rssiThreshold?: number | null;
};

export type ResourceButton =
  | {
      id: string;
      name: string;
      mode?: "keyboard";
      key: number;
    }
  | {
      id: string;
      name: string;
      mode: "gpio";
      nodeId: string;
      pin: number;
      pulseMs: number;
      activeLow: boolean;
    };

/** The cabinet's card and coin, or typing. */
export type GameControls = "cabinet" | "text";
export type GameAccess = { mode: "none" } | { mode: "everyone" } | { mode: "groups"; groupIds: string[] };
export type HostProgram = {
  /** How the platform and the launcher refer to the program. Never typed or shown. */
  name: string;
  path: string;
  /** The game's name; the identifier stands in without one. */
  title?: string;
  /** Absent is `cabinet`. */
  controls?: GameControls;
  /** Absent is `none`. */
  access?: GameAccess;
  /** Game data pack directories for smart unpack. */
  dataDirs?: string[];
};

export type HostUpdateSource =
  | { mode: "platform" }
  | { mode: "github" }
  | { mode: "mirror"; prefix: string }
  | { mode: "custom"; manifestUrl: string };

export type HostConfig = {
  nodeId: string;
  defaultProgram: string | null;
  programs: HostProgram[];
  allowedRoots?: string[];
  updateSource?: HostUpdateSource;
};

export type IotConfig = {
  nodeId: string;
  haWatch: boolean;
  ble: {
    enabled: boolean;
    beaconId: number | null;
    txPower: number;
    rssiThreshold: number;
  };
};

export type HostStatus = {
  bound: boolean;
  online: boolean | null;
  program: string | null;
  version: string | null;
  nodeId: string | null;
  config: {
    default: string | null;
    programs: HostProgram[];
    allowedRoots?: string[];
    updateSource?: HostUpdateSource;
  } | null;
};

export type CoinFeedbackSignal = "cabinet.coin" | "cabinet.consumed" | "cabinet.activity";
export type CoinFeedbackEdge = "falling" | "rising" | "both";

export type ResourceCoinConfig = {
  keyId?: string | null;
  cap?: number | null;
  afterSwipe?: boolean;
  feedbackNodeId?: string | null;
  feedbackPin?: number | null;
  feedbackEdge?: CoinFeedbackEdge;
  feedbackDebounceMs?: number;
  feedbackSignal?: CoinFeedbackSignal;
};

export type HostFsEntry = {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  modifiedMs: number | null;
};

export type HostPowerShellResult = {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
};

export type HostDownloadInspectFile = {
  id: string;
  name: string;
  relativePath: string;
  size: number;
  sizeUnknown?: boolean;
  sha1?: string | null;
  restricted?: boolean;
  exists: boolean;
  existingSize?: number | null;
  existingIsDir?: boolean;
};

export type HostDownloadInspectResult = {
  kind: "qq_flash" | "https";
  title: string;
  destDir: string;
  expiredAt?: number | null;
  totalFiles: number;
  totalSize: number;
  truncated?: boolean;
  files: HostDownloadInspectFile[];
};

export type HostDownloadTaskFile = {
  id: string;
  name: string;
  relativePath: string;
  size: number;
  sizeUnknown?: boolean;
  downloadedBytes: number;
  status: "pending" | "downloading" | "completed" | "skipped" | "failed";
  error?: string | null;
};

export type HostDownloadTask = {
  taskId: string;
  kind: "qq_flash" | "https";
  title: string;
  destDir: string;
  conflict: "skip" | "overwrite";
  status: "downloading" | "captcha_required" | "completed" | "failed" | "cancelled";
  totalFiles: number;
  completedFiles: number;
  skippedFiles: number;
  failedFiles: number;
  totalBytes: number;
  downloadedBytes: number;
  bytesPerSec: number;
  currentFile?: string | null;
  captcha?: {
    appId: string;
    attempts: number;
    message: string;
  } | null;
  error?: string | null;
  files: HostDownloadTaskFile[];
};

export type HostSmartPackage = {
  id: string;
  name: string;
  relPath: string;
  marker: string;
  fileCount: number;
  totalBytes: number;
};

export type HostSmartPlacedPackage = {
  packageId: string;
  name: string;
  destPath: string;
  status: "placed" | "skipped";
};

export type HostArchiveTask = {
  taskId: string;
  format: "opt" | "app" | "zip" | "7z";
  name: string;
  sourcePath: string;
  destDir: string;
  conflict: "skip" | "overwrite";
  status: "extracting" | "awaiting_confirm" | "placing" | "completed" | "failed" | "cancelled";
  extractedFiles: number;
  skippedFiles: number;
  totalBytes: number;
  extractedBytes: number;
  currentFile?: string | null;
  error?: string | null;
  smart?: boolean;
  autoPlace?: boolean;
  stagingDir?: string | null;
  packages?: HostSmartPackage[];
  placedPackages?: HostSmartPlacedPackage[];
  placedCount?: number;
  skippedPackages?: number;
};

export type HostTaskEntry = {
  kind: "download" | "archive" | "update";
  startedAt: number;
  canRetry: boolean;
  task: {
    taskId: string; status: string; title?: string; name?: string; destDir?: string;
    currentFile?: string | null; error?: string | null; version?: string | null;
    totalBytes?: number; downloadedBytes?: number; extractedBytes?: number; bytesPerSec?: number;
  };
};
export type HostCommandInput =
  | { action: "stop" }
  | { action: "switch"; name: string }
  | { action: "key"; key: string | number; count?: number }
  | { action: "text"; text: string }
  | { action: "tasks.remove"; taskId: string }
  | { action: "tasks.list" }
  | { action: "tasks.retry"; taskId: string }
  | { action: "maintenance.set"; enabled: boolean }
  | { action: "update.check" }
  | { action: "update.apply"; path?: string; url?: string; sha256?: string; signature?: string; force?: boolean }
  | { action: "screenshot"; monitor?: number }
  | { action: "reboot" }
  | { action: "shutdown" }
  | { action: "fs.list"; path: string }
  | { action: "fs.read"; path: string; encoding?: "utf8" | "base64" }
  | { action: "fs.write"; path: string; content: string; encoding?: "utf8" | "base64"; createDirs?: boolean }
  | { action: "fs.mkdir"; path: string; recursive?: boolean }
  | { action: "fs.rename"; from: string; to: string; overwrite?: boolean }
  | { action: "fs.copy"; from: string; to: string; overwrite?: boolean }
  | { action: "fs.delete"; path: string; recursive?: boolean }
  | { action: "powershell"; script: string; cwd?: string; timeoutMs?: number; shell?: "powershell" | "pwsh" }
  | { action: "download.inspect"; source: string; destDir: string }
  | {
      action: "download.start";
      source: string;
      destDir: string;
      conflict: "skip" | "overwrite";
      fileIds?: string[];
      filename?: string;
    }
  | { action: "download.status"; taskId?: string }
  | { action: "download.captcha"; taskId: string; ticket: string; randstr: string }
  | { action: "download.cancel"; taskId?: string }
  | {
      action: "archive.extract";
      path: string;
      destDir?: string;
      conflict: "skip" | "overwrite";
      password?: string;
      smart?: boolean;
      autoPlace?: boolean;
    }
  | {
      action: "archive.smartApply";
      taskId: string;
      placements: Array<{ packageId: string; destDir: string; folderName?: string }>;
      conflict: "skip" | "overwrite";
      cleanup?: boolean;
    }
  | { action: "archive.smartDiscard"; taskId?: string }
  | { action: "archive.status"; taskId?: string }
  | { action: "archive.cancel"; taskId?: string };

export type MerchantBot = {
  id: string;
  publicId: string;
  shopId: string;
  name: string;
  enabled: boolean;
  adapter: import("@prism/core").BotAdapterId;
  config: import("@prism/core").BotConfigV2;
  hasBotToken: boolean;
  botLastUsedAt: string | null;
  botOnline: boolean | null;
  hasQqOfficialSecret: boolean;
  qqOfficialWebhookUrl: string;
  qqOfficialLastWebhookAt: string | null;
  createdAt: string;
  updatedAt: string;
};

/** What a shop bot offers players and staff; everything else it is told comes from the platform. */
export type QqOfficialBotSettings = {
  appId: string;
  sandbox?: boolean;
  richMessages?: boolean;
  welcomeEnabled?: boolean;
  nameDisplayMode?: "group_card" | "nickname";
  quickActions?: import("@prism/core").BotQuickActionId[];
  broadcastQuickActions?: boolean;
  knownGroups?: Array<{
    groupOpenId: string;
    name?: string;
    joinedAt: string;
    rejectProactive?: boolean;
    showAdminCommands?: boolean;
  }>;
};

export type ShopBotChatConfig = {
  channel: string;
  name?: string;
};

export type ShopBotChat = {
  channel: string;
  provider: string;
  kind: "group" | "private";
  targetId: string;
  fetchedName?: string;
  remark?: string;
  displayName: string;
  botIds: string[];
  lastSeenAt?: string;
  rejectProactive: boolean;
  manual: boolean;
};

export type ShopBotChatDirectory = {
  settings: { chats: ShopBotChatConfig[] };
  chats: ShopBotChat[];
  bots: Array<{
    id: string;
    publicId: string;
    name: string;
    adapter: import("@prism/core").BotAdapterId;
    enabled: boolean;
  }>;
};

export type BotChatRole = import("@prism/core").BotChatRole;
export type BotChatCommandMode = import("@prism/core").BotChatCommandMode;
export type BotChatAnnouncementConfig = import("@prism/core").BotChatAnnouncementConfig;
export type BotChatRule = import("@prism/core").BotChatRule;

export type BotSettings = {
  adapter?: import("@prism/core").BotAdapterId;
  replyTemplates?: Record<string, string>;
  replyButtons?: Record<string, import("@prism/core").BotSceneButtonConfig>;
  replyGroups?: import("@prism/core").BotReplyGroup[];
  chatRules?: import("@prism/core").BotChatRule[];
  commandAliases?: import("@prism/core").BotCommandAliasMap;
  playerCommands: "all" | "readonly";
  readOnlyNotice: string;
  staffCommands: boolean;
  powerOffStaffOnly: boolean;
  doorResourceId: string | null;
  /** `login`/`入场` also hands out the door code. */
  doorPasswordOnEntry: boolean;
  /** Everything the bot announces, where and in which words, one group at a time; with none it announces nothing. */
  announceGroups: import("@prism/core").AnnouncementGroup[];
  /** Minutes before an idle power-off its warning is said; 0 for never. */
  idleReminderMinutes: number;
  /** Optional QQ Official Bot Webhook config (stateless HTTP callback, no WebSocket/DO). */
  qqOfficial?: QqOfficialBotSettings | null;
};

/** A set of resources that bill the same default plan. The default group is the shop's own. */
export type ResourceGroup = {
  id: string;
  name: string;
  enabled: boolean;
  isDefault: boolean;
  defaultPricingConfigId: string | null;
  resourceCount: number;
};

export type UserSummary = {
  id: string;
  username: string;
  displayName: string;
  role: User["role"];
  bannedAt?: string | null;
  createdAt: string;
};

export type ShopMember = {
  id: string;
  userId: string;
  username: string;
  displayName: string;
  role: "owner" | "staff";
  permissions: ShopPermission[];
  createdAt: string;
};

export type Ban = {
  id: string;
  subjectType: "user" | "ip" | "card" | "machine";
  subjectValue: string;
  reason: string;
  expiresAt?: string | null;
  createdAt: string;
};

export type AuthIdentity = {
  id: string;
  provider: string;
  username?: string | null;
  displayName?: string | null;
  createdAt: string;
  lastLoginAt?: string | null;
};

export type Passkey = {
  id: string;
  name: string;
  providerName?: string | null;
  deviceType: string;
  backedUp: number;
  createdAt: string;
  lastUsedAt?: string | null;
};

/**
 * What the server wants the player told, and how: `dialog` interrupts, `inline`
 * belongs next to what they touched, `none` only runs `flow`.
 */
export type Notice = import("@prism/page-protocol").PageNotice;

/** A problem found on this device that is part of normal use (no location fix yet): shown inline. */
export class InlineError extends Error {
  constructor(message: string, readonly code = "LOCATION_UNAVAILABLE") { super(message); }
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly details?: unknown,
    readonly retryAfterMs?: number,
    readonly notice?: Notice,
    /** The server's own wording, for staff screens. */
    readonly reason?: string,
  ) {
    super(notice?.body ?? message);
    if (notice) rememberPlayerText(notice.body);
  }

  get sessionExpired(): boolean {
    return (
      this.code === "TICKET_EXPIRED" ||
      this.notice?.flow === "expired" ||
      this.message === "本次会话已失效" ||
      this.message === "缺少会话凭证"
    );
  }
}

const playerReads = new PlayerReadCache();
export const invalidatePlayerReads = () => playerReads.clear();
export async function api<T>(path: string, options: RequestInit = {}): Promise<T> {
  const readOnly = (options.method ?? "GET").toUpperCase() === "GET";
  const shop = /^\/api\/v1\/shops\/[^/?]+(?:\?pricing=raw)?$/.test(path);
  const summary = /^\/api\/v1\/shops\/[^/]+\/player\/me$/.test(path);
  if (readOnly && (shop || summary)) {
    const user = typeof sessionStorage === "undefined" ? "" : sessionStorage.getItem("prism.user") ?? "";
    return subscribeRead(playerReads.read(`${user}:${path}`, shop ? 30_000 : 1000,
      () => fetchApi<T>(path, { ...options, signal: undefined })), options.signal);
  }
  const result = await fetchApi<T>(path, options);
  if (!readOnly) invalidatePlayerReads();
  return result;
}

async function fetchApi<T>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const send = async () => {
    const startedAt = performance.now();
    try {
      const answer = await fetch(path, {
        ...options,
        cache: "no-store",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          // Player-facing text comes back in this language.
          "accept-language": activeLocale(),
          ...options.headers,
        },
      });
      pageReport.request(options.method ?? "GET", performance.now() - startedAt, true);
      return answer;
    } catch (error) {
      if (!options.signal?.aborted) pageReport.request(options.method ?? "GET", performance.now() - startedAt, false);
      throw error;
    }
  };
  let response: Response;
  try { response = await send(); }
  catch (error) {
    const readOnly = (options.method ?? "GET").toUpperCase() === "GET" || path.endsWith("/checkout/preview");
    if (!(error instanceof TypeError) || !readOnly || options.signal?.aborted) throw error;
    await new Promise((resolve) => setTimeout(resolve, 300));
    response = await send();
  }
  return readApiResponse<T>(response);
}

async function readApiResponse<T>(response: Response): Promise<T> {
  const payload = (await response.json().catch(() => ({}))) as {
    data?: T;
    error?: { code: string; message: string; details?: unknown; notice?: Notice; reason?: string };
  };
  if (!response.ok)
    throw new ApiError(
      payload.error?.message || `Request failed (${response.status})`,
      response.status,
      payload.error?.code,
      payload.error?.details,
      parseRetryAfter(response.headers.get("retry-after")),
      payload.error?.notice,
      payload.error?.reason,
    );
  return payload.data as T;
}

/** XHR reports bytes sent; reaching 100% still waits for the server's keyed upload response. */
export function uploadApi<T>(path: string, body: unknown, onProgress: (fraction: number) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const startedAt = performance.now();
    xhr.open("POST", path);
    xhr.withCredentials = true;
    xhr.timeout = 120_000;
    xhr.setRequestHeader("content-type", "application/json");
    xhr.setRequestHeader("accept-language", activeLocale());
    xhr.upload.onprogress = event => {
      if (event.lengthComputable && event.total > 0) onProgress(Math.min(1, event.loaded / event.total));
    };
    xhr.upload.onload = () => onProgress(1);
    xhr.onload = () => {
      pageReport.request("POST", performance.now() - startedAt, true);
      void readApiResponse<T>(new Response(xhr.responseText || null, {
        status: xhr.status, headers: { "retry-after": xhr.getResponseHeader("retry-after") ?? "" },
      })).then(value => { invalidatePlayerReads(); resolve(value); }, reject);
    };
    const failed = (message: string) => {
      pageReport.request("POST", performance.now() - startedAt, false);
      reject(new TypeError(message));
    };
    xhr.onerror = () => failed("Network request failed");
    xhr.ontimeout = () => failed("Upload timed out");
    xhr.onabort = () => failed("Upload cancelled");
    xhr.send(JSON.stringify(body));
  });
}

export function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  const delay = /^\d+(?:\.\d+)?$/.test(value.trim()) ? seconds * 1000 : Date.parse(value) - now;
  return Number.isFinite(delay) ? Math.max(0, delay) : undefined;
}

export const Api = {
  me: () => api<{ user: User | null }>("/api/v1/me"),
  passkeyOptions: () =>
    api<PublicKeyCredentialRequestOptionsJSON>("/api/v1/auth/passkey/options"),
  loginWithPasskey: (response: AuthenticationResponseJSON) =>
    api<{ ok: true }>("/api/v1/auth/passkey", {
      method: "POST",
      body: JSON.stringify(response),
    }),
  passkeyRegistrationOptions: () =>
    api<PublicKeyCredentialCreationOptionsJSON>(
      "/api/v1/auth/passkey/register/options",
    ),
  registerPasskey: (credential: RegistrationResponseJSON, name?: string) =>
    api<{ ok: true }>("/api/v1/auth/passkey/register", {
      method: "POST",
      body: JSON.stringify({ credential, name }),
    }),
  logout: () => api<{ ok: true }>("/api/v1/auth/logout", { method: "POST" }),
  account: () =>
    api<{ identities: AuthIdentity[]; passkeys: Passkey[] }>("/api/v1/account"),
  deletePasskey: (id: string) =>
    api<{ ok: true }>(`/api/v1/account/passkeys/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  oauthAuthorizations: () =>
    api<{
      authorizations: McpAuthorizationSession[];
      permissionsCatalog: McpPermissionDefinition[];
      availableShops: AccessibleMcpShop[];
    }>("/api/v1/account/oauth-authorizations"),
  updateOAuthAuthorization: (
    id: string,
    input: {
      permissions: McpPermission[];
      shopIds?: string[];
      offlineAccess?: boolean;
    },
  ) =>
    api<{ authorization: McpAuthorizationSession }>(
      `/api/v1/account/oauth-authorizations/${encodeURIComponent(id)}`,
      {
        method: "PATCH",
        body: JSON.stringify(input),
      },
    ),
  revokeOAuthAuthorization: (id: string) =>
    api<{ ok: true; revoked: true }>(
      `/api/v1/account/oauth-authorizations/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    ),
  revokeAllOAuthAuthorizations: (shopId?: string) =>
    api<{ ok: true; revokedCount: number }>(
      "/api/v1/account/oauth-authorizations/revoke-all",
      {
        method: "POST",
        body: JSON.stringify(shopId ? { shopId } : {}),
      },
    ),
  clearOAuthAuthorizationHistory: () =>
    api<{ ok: true; deletedCount: number }>(
      "/api/v1/account/oauth-authorizations/history",
      { method: "DELETE" },
    ),
  cards: () =>
    api<{
      cards: Card[];
      authorizationRequired: boolean;
      syncError: string | null;
    }>("/api/v1/cards"),
  /** Open a short window in which the card put on this cabinet's reader is added to the account. */
  startCardCapture: (input: { ticket: string; location?: unknown }) =>
    api<{ captureId: string; expiresAt: string }>("/api/v1/devices/session/cards/capture", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  cancelCardCapture: (captureId: string, ticket: string) =>
    api<{ ok: boolean }>(
      `/api/v1/devices/session/cards/capture/${encodeURIComponent(captureId)}?ticket=${encodeURIComponent(ticket)}`,
      { method: "DELETE" },
    ),
  cardCaptureResult: (captureId: string, ticket: string) =>
    api<{ status: "waiting" | "expired" | "added" | "bound" | "exists" | "taken" | "unsupported"; cardType?: string }>(
      `/api/v1/devices/session/cards/capture/${encodeURIComponent(captureId)}?ticket=${encodeURIComponent(ticket)}`,
    ),
  syncCards: () =>
    api<{
      cards: Card[];
      authorizationRequired: boolean;
      syncError: string | null;
    }>("/api/v1/cards/sync", {
      method: "POST",
    }),
  createCard: (label: string, accessCode: string) =>
    api<{ card: Card }>("/api/v1/cards", {
      method: "POST",
      body: JSON.stringify({ label, accessCode }),
    }),
  deleteCard: (id: string) =>
    api<{ ok: true }>(`/api/v1/cards/${id}`, { method: "DELETE" }),
  shops: () => api<{ shops: Shop[] }>("/api/v1/merchant/shops"),
  createShop: (input: {
    name: string;
    heroData?: string | null;
    latitude: number;
    longitude: number;
    radiusMeters: number;
  }) =>
    api<{ shop: Shop }>("/api/v1/merchant/shops", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateShop: (
    id: string,
    input: {
      name?: string;
      heroData?: string | null;
      latitude?: number;
      longitude?: number;
      radiusMeters?: number;
    },
  ) =>
    api<{ shop: Shop }>(`/api/v1/merchant/shops/${id}`, {
      method: "PATCH",
      body: JSON.stringify(input),
    }),
  deleteShop: (id: string) =>
    api<{ ok: true }>(`/api/v1/merchant/shops/${id}`, { method: "DELETE" }),
  machines: (shopId: string) =>
    api<{ machines: Resource[] }>(
      `/api/v1/merchant/machines?shopId=${encodeURIComponent(shopId)}`,
    ),
  resourceGroups: (shopId: string) =>
    api<{ resourceGroups: ResourceGroup[] }>(
      `/api/v1/merchant/resource-groups?shopId=${encodeURIComponent(shopId)}`,
    ),
  createResourceGroup: (input: { shopId: string; name: string; defaultPricingConfigId: string | null }) =>
    api<{ resourceGroup: ResourceGroup }>("/api/v1/merchant/resource-groups", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateResourceGroup: (
    id: string,
    input: { shopId: string; name?: string; enabled?: boolean; defaultPricingConfigId?: string | null },
  ) =>
    api<{ resourceGroup: ResourceGroup }>(`/api/v1/merchant/resource-groups/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(input),
    }),
  deleteResourceGroup: (shopId: string, id: string) =>
    api<{ ok: true }>(
      `/api/v1/merchant/resource-groups/${encodeURIComponent(id)}?shopId=${encodeURIComponent(shopId)}`,
      { method: "DELETE" },
    ),
  createResource: (input: {
    shopId: string;
    name: string;
    hinataUrl: string;
    hinataPassword?: string | undefined;
    enabled: boolean;
  }) =>
    api<{ machine: Resource }>("/api/v1/merchant/machines", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateResource: (
    id: string,
    input: {
      name?: string | undefined;
      hinataUrl?: string | undefined;
      hinataPassword?: string | null | undefined;
      enabled?: boolean | undefined;
    },
  ) =>
    api<{ ok: true }>(`/api/v1/merchant/machines/${id}`, {
      method: "PATCH",
      body: JSON.stringify(input),
    }),
  deleteResource: (id: string) =>
    api<{ ok: true }>(`/api/v1/merchant/machines/${encodeURIComponent(id)}`, { method: "DELETE" }),
  nodes: (shopId: string, kind?: NodeKind) => {
    const params = new URLSearchParams({ shopId });
    if (kind) params.set("kind", kind);
    return api<{ nodes: ShopNode[] }>(`/api/v1/merchant/nodes?${params.toString()}`);
  },
  createNode: (input: {
    shopId: string;
    kind: NodeKind;
    name: string;
    enabled?: boolean;
    config?: Record<string, unknown>;
  }) =>
    api<{ node: ShopNode; token: string; wsUrl: string }>("/api/v1/merchant/nodes", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateNode: (
    id: string,
    input: {
      shopId: string;
      name?: string;
      enabled?: boolean;
      config?: Record<string, unknown>;
      rotateToken?: boolean;
    },
  ) =>
    api<{ node: ShopNode; token?: string; wsUrl?: string }>(
      `/api/v1/merchant/nodes/${encodeURIComponent(id)}`,
      { method: "PATCH", body: JSON.stringify(input) },
    ),
  deleteNode: (shopId: string, id: string) =>
    api<{ ok: true }>(
      `/api/v1/merchant/nodes/${encodeURIComponent(id)}?shopId=${encodeURIComponent(shopId)}`,
      { method: "DELETE" },
    ),
  beacons: (shopId: string) =>
    api<{ beacons: ShopBeacon[] }>(`/api/v1/merchant/beacons?shopId=${encodeURIComponent(shopId)}`),
  bots: (shopId: string) =>
    api<{ bots: MerchantBot[] }>(`/api/v1/merchant/bots?shopId=${encodeURIComponent(shopId)}`),
  createBot: (input: {
    shopId: string;
    name: string;
    enabled?: boolean;
    adapter?: import("@prism/core").BotAdapterId;
    config?: import("@prism/core").BotConfigV2;
    issueToken?: boolean;
    qqOfficialSecret?: string;
  }) =>
    api<{ bot: MerchantBot; botToken?: string }>("/api/v1/merchant/bots", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateBot: (
    botId: string,
    input: {
      name?: string;
      enabled?: boolean;
      adapter?: import("@prism/core").BotAdapterId;
      config?: import("@prism/core").BotConfigV2;
      rotateToken?: boolean;
      qqOfficialSecret?: string;
      clearQqOfficialSecret?: boolean;
    },
  ) =>
    api<{ bot: MerchantBot; botToken?: string }>(
      `/api/v1/merchant/bots/${encodeURIComponent(botId)}`,
      { method: "PATCH", body: JSON.stringify(input) },
    ),
  deleteBot: (botId: string) =>
    api<{ ok: true }>(`/api/v1/merchant/bots/${encodeURIComponent(botId)}`, {
      method: "DELETE",
    }),
  syncBotQqCommands: (botId: string) =>
    api<{
      panels: Array<{
        scope: "c2c" | "group";
        targetType: "all" | "specific";
        tier: string;
        panelId: string;
        action: "created" | "updated" | "deleted";
        targetCount?: number;
      }>;
    }>(`/api/v1/merchant/bots/${encodeURIComponent(botId)}/qq-bot/sync-commands`, {
      method: "POST",
    }),
  testBotQqConnection: (botId: string) =>
    api<{
      ok: true;
      appId: string;
      sandbox: boolean;
      latencyMs: number;
    }>(`/api/v1/merchant/bots/${encodeURIComponent(botId)}/qq-bot/test`, {
      method: "POST",
    }),
  exportBot: (botId: string, includeChats = false) =>
    api<import("@prism/core").BotConfigTransferV2>(
      `/api/v1/merchant/bots/${encodeURIComponent(botId)}/export${includeChats ? "?includeChats=1" : ""}`,
    ),
  importBot: (botId: string, rawJson: string) =>
    api<{
      bot: MerchantBot;
      summary: { profiles: number; aliases: number; templates: number; chats: number };
      warnings: Array<{ code: string; message: string }>;
    }>(`/api/v1/merchant/bots/${encodeURIComponent(botId)}/import`, {
      method: "POST",
      body: rawJson,
    }),
  botChatsForBot: (botId: string) =>
    api<ShopBotChatDirectory>(`/api/v1/merchant/bots/${encodeURIComponent(botId)}/chats`),
  saveBotChatsForBot: (shopId: string, botId: string, chats: ShopBotChatConfig[]) =>
    api<ShopBotChatDirectory>(
      `/api/v1/merchant/bot-chats?shopId=${encodeURIComponent(shopId)}&botId=${encodeURIComponent(botId)}`,
      { method: "PUT", body: JSON.stringify({ shopId, botId, chats }) },
    ),
  hostStatus: (machineId: string) =>
    api<HostStatus>(`/api/v1/merchant/machines/${encodeURIComponent(machineId)}/host`),
  hostConfigUpdate: (
    machineId: string,
    config: {
      nodeId?: string;
      defaultProgram?: string | null;
      programs: HostProgram[];
      allowedRoots?: string[];
      updateSource?: HostUpdateSource | null;
    },
  ) =>
    api<{ ok: true; config: HostConfig }>(
      `/api/v1/merchant/machines/${encodeURIComponent(machineId)}/host/config`,
      { method: "PUT", body: JSON.stringify(config) },
    ),
  hostTasks: (machineId: string) => api<{ ok: boolean; tasks: HostTaskEntry[]; maintenance: boolean; program: string | null; error?: string }>(`/api/v1/merchant/machines/${encodeURIComponent(machineId)}/host/tasks`),
  hostDownloadStatus: (machineId: string, taskId?: string) =>
    api<{ ok: boolean; task: HostDownloadTask | null }>(
      `/api/v1/merchant/machines/${encodeURIComponent(machineId)}/host/download${
        taskId ? `?taskId=${encodeURIComponent(taskId)}` : ""
      }`,
    ),
  hostArchiveStatus: (machineId: string, taskId?: string) =>
    api<{ ok: boolean; task: HostArchiveTask | null }>(
      `/api/v1/merchant/machines/${encodeURIComponent(machineId)}/host/archive${
        taskId ? `?taskId=${encodeURIComponent(taskId)}` : ""
      }`,
    ),
  hostCommand: (machineId: string, command: HostCommandInput) =>
    api<{ ok: boolean; result?: Record<string, unknown>; error?: string }>(
      `/api/v1/merchant/machines/${encodeURIComponent(machineId)}/host/commands`,
      { method: "POST", body: JSON.stringify(command) },
    ),
  ttlockLocks: (shopId: string) =>
    api<{ locks: TTLockLockOption[] }>(
      `/api/v1/merchant/ttlock/locks?shopId=${encodeURIComponent(shopId)}`,
    ),
  ttlockTest: (
    shopId: string,
    connection?: {
      baseUrl?: string;
      clientId?: string;
      clientSecret?: string;
      appAccount?: string;
      appPwd?: string;
      accessToken?: string;
      refreshToken?: string;
    },
  ) =>
    api<{ ok: true; lockCount: number; locks: TTLockLockOption[] }>(
      `/api/v1/merchant/ttlock/test?shopId=${encodeURIComponent(shopId)}`,
      {
        method: "POST",
        body: JSON.stringify(connection ?? {}),
      },
    ),
  doorManagementCatalog: (machineId: string) => api<{ operations: TTLockManagementOperation[] }>(`/api/v1/merchant/machines/${encodeURIComponent(machineId)}/door/management`),
  doorManagement: (machineId: string, request: { operationId: string; command: string; parameters: Record<string, unknown>; confirmed?: boolean }) =>
    api<TTLockManagementResult>(`/api/v1/merchant/machines/${encodeURIComponent(machineId)}/door/management`, { method: "POST", body: JSON.stringify(request) }),
  doorSummary: (machineId: string, options?: { sync?: "cloud"; force?: boolean }) => {
    const params = new URLSearchParams();
    if (options?.sync) params.set("sync", options.sync);
    if (options?.force) params.set("force", "1");
    const qs = params.toString();
    return api<{
      lockId: number;
      configured: boolean;
      summary: DoorSummary;
      gateways: TTLockGateway[];
      cloudError: string | null;
    }>(`/api/v1/merchant/machines/${encodeURIComponent(machineId)}/door${qs ? `?${qs}` : ""}`);
  },
  doorRefresh: (machineId: string, mode: "cloud" | "battery" | "open_state") =>
    api<{
      lockId: number;
      summary: DoorSummary;
      gateways?: TTLockGateway[];
      cloudError?: string;
    }>(`/api/v1/merchant/machines/${encodeURIComponent(machineId)}/door/refresh`, {
      method: "POST",
      body: JSON.stringify({ mode }),
    }),
  doorRecords: (
    machineId: string,
    input?: { pageNo?: number; pageSize?: number; days?: number },
  ) => {
    const params = new URLSearchParams();
    if (input?.pageNo) params.set("pageNo", String(input.pageNo));
    if (input?.pageSize) params.set("pageSize", String(input.pageSize));
    if (input?.days) params.set("days", String(input.days));
    const qs = params.toString();
    return api<{
      records: TTLockRecordView[];
      pageNo: number;
      pageSize: number;
      pages: number;
      total: number;
    }>(`/api/v1/merchant/machines/${encodeURIComponent(machineId)}/door/records${qs ? `?${qs}` : ""}`);
  },
  shopMembers: (shopId: string) =>
    api<{ members: ShopMember[] }>(
      `/api/v1/merchant/shop-members?shopId=${encodeURIComponent(shopId)}`,
    ),
  addShopMember: (input: {
    shopId: string;
    user: string;
    role: "owner" | "staff";
    permissions?: ShopPermission[];
  }) =>
    api<{ ok: true }>("/api/v1/merchant/shop-members", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateShopMemberPermissions: (id: string, permissions: ShopPermission[]) =>
    api<{ permissions: ShopPermission[] }>(
      `/api/v1/merchant/shop-members/${encodeURIComponent(id)}/permissions`,
      {
        method: "PUT",
        body: JSON.stringify({ permissions }),
      },
    ),
  removeShopMember: (id: string) =>
    api<{ ok: true }>(`/api/v1/merchant/shop-members/${id}`, {
      method: "DELETE",
    }),
  adminUsers: (query?: string) =>
    api<{ users: UserSummary[] }>(
      `/api/v1/admin/users${query ? `?query=${encodeURIComponent(query)}` : ""}`,
    ),
  setUserRole: (userId: string, role: User["role"]) =>
    api<{ ok: true }>("/api/v1/admin/users/role", {
      method: "POST",
      body: JSON.stringify({ userId, role }),
    }),
  deleteUser: (userId: string) =>
    api<{ ok: true }>(`/api/v1/admin/users/${encodeURIComponent(userId)}`, { method: "DELETE" }),
  bans: () => api<{ bans: Ban[] }>("/api/v1/admin/bans"),
  createBan: (input: {
    subjectType: Ban["subjectType"];
    subjectValue: string;
    reason: string;
    expiresAt?: string;
  }) =>
    api<{ ok: true }>("/api/v1/admin/bans", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  deleteBan: (id: string) =>
    api<{ ok: true }>(`/api/v1/admin/bans/${id}`, { method: "DELETE" }),
};

export type TTLockFeatures = {
  passcode: boolean;
  icCard: boolean;
  fingerprint: boolean;
  remoteUnlock: boolean;
  doorSensor: boolean;
  passageMode: boolean;
};

export type DoorPassageModeConfig = {
  advanced?: boolean;
  enabled: boolean;
  isAllDay: boolean;
  startMinutes: number | null;
  endMinutes: number | null;
  weekDays: number[];
};

export type TTLockManagementField = {
  key: string; label: string; kind: "text" | "password" | "number" | "datetime" | "select" | "schedule" | "image";
  required?: boolean; min?: number; max?: number; pattern?: string;
  options?: { value: number; label: string }[];
};
export type TTLockManagementOperation = {
  id: string; group: string; label: string; readOnly?: boolean; asyncDelivery?: boolean; destructive?: boolean; confirmWhen?: { field: string; value: number }; fields: TTLockManagementField[];
};
export type TTLockManagementResult = {
  completed: boolean; replayed: boolean;
  result: { rows: { label: string; value: string }[][]; pageNo?: number; pages?: number; total?: number } | null;
};

export type DoorSummary = {
  lockId: number;
  lockAlias: string | null;
  lockMac: string | null;
  electricQuantity: number | null;
  electricUpdatedAt: string | null;
  liveBatteryQueriedAt: string | null;
  hasGateway: boolean | null;
  openState: "locked" | "unlocked" | "unknown" | null;
  openStateUpdatedAt: string | null;
  passageMode: DoorPassageModeConfig | null;
  featureValue: string | null;
  modelNum: string | null;
  firmwareRevision: string | null;
  syncedAt: string | null;
  lowBattery: boolean;
  features: TTLockFeatures | null;
};

export type TTLockLockOption = {
  lockId: number;
  lockName: string;
  lockAlias: string;
  lockMac: string;
  electricQuantity: number | null;
  hasGateway: boolean;
  featureValue: string | null;
  features: TTLockFeatures | null;
};

export type TTLockGateway = {
  gatewayId: number;
  gatewayMac: string;
  gatewayName: string;
  rssi: number | null;
  isOnline: boolean;
};

export type TTLockRecordView = {
  recordId: number | null;
  lockId: number | null;
  recordType: number;
  recordTypeLabel: string;
  success: boolean;
  username: string | null;
  electricQuantity: number | null;
  lockDate: number;
  serverDate: number | null;
  lockAt: string;
  serverAt: string | null;
};

/**
 * Device actions: a swipe, a coin, power. The server keeps whatever it answered
 * under the request ID, failures included, so a retry with the same ID only
 * replays that answer; and the next action is a new request, not one to hold
 * back until the last is settled.
 */
const isDeviceAction = (path: string) =>
  /\/(merchant\/machines\/[^/]+|devices\/session)\/actions$/.test(path);

/**
 * Keep the request ID through network errors and page reloads. A device action
 * keeps it only while no answer came back, and a different action replaces it.
 */
export async function playerOperation<T>(
  path: string,
  body: Record<string, unknown>,
): Promise<T> {
  const key = `prism.pending:${sessionStorage.getItem("prism.user") ?? ""}:${path}${path === "/api/v1/devices/session/actions" ? `:${body.ticket}:${body.action}` : path.endsWith("/player/session/start") ? `:${body.ticket}` : ""}`;
  const { location: _location, ...payload } = body;
  const fingerprint = JSON.stringify(payload);
  const device = isDeviceAction(path);
  const stored = sessionStorage.getItem(key);
  const kept = stored ? (JSON.parse(stored) as { id: string; fingerprint: string }) : null;
  const pending = kept && (kept.fingerprint === fingerprint || !device)
    ? kept
    : { id: crypto.randomUUID(), fingerprint };
  if (pending.fingerprint !== fingerprint)
    throw new ApiError(
      "请稍后再试",
      409,
      "OPERATION_PENDING",
    );
  sessionStorage.setItem(key, JSON.stringify(pending));
  try {
    const result = await api<T>(path, {
      method: "POST",
      body: JSON.stringify({ ...body, operationId: pending.id }),
    });
    sessionStorage.removeItem(key);
    return result;
  } catch (error) {
    if (
      error instanceof ApiError &&
      (error.status < 500 || device) &&
      error.code !== "OPERATION_PENDING"
    )
      sessionStorage.removeItem(key);
    throw error;
  }
}

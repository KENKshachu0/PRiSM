/**
 * Unified edge-node protocol definitions and wire-format adapters.
 *
 * Every edge node (`hinata_io`, `launcher`, `iot`) follows the same server-
 * driven lifecycle: the node only stores how to connect (`url` + `token`),
 * announces passive runtime metadata on connect (`hello`), sends periodic
 * heartbeats, receives pushed runtime configuration, and answers RPC commands.
 *
 * Only the wire framing differs by `NodeKind`:
 * - `hinata_io`: keeps its existing action/JSON-RPC hybrid protocol so deployed
 *   IO builds keep working unchanged.
 * - `launcher` & `iot`: speak uniform JSON-RPC 2.0 (`node.hello`,
 *   `node.heartbeat`, `node.setConfig`, `ha.watch`, `ha.unwatch`, and typed
 *   command methods).
 */
import { z } from "zod";
import {
  isRecord,
  parseCabinetEvent,
  parseClientHello,
  parseHaStates,
  parseHeartbeat,
  parseIoEvent,
  parseReadersEvent,
  type CabinetSnapshot,
  type ClientHello,
  type HaReport,
  type IoEvent,
  type IoHeartbeat,
  type IoReader,
} from "./aimeio-relay.js";

export type HaHealth = IoHeartbeat["ha"][number];

export const nodeKinds = ["hinata_io", "launcher", "iot"] as const;
export type NodeKind = (typeof nodeKinds)[number];

export const nodeKindSchema = z.enum(nodeKinds);

// ---------------------------------------------------------------------------
// Node-own stored configuration (`shop_nodes.config_json`)
// ---------------------------------------------------------------------------

export const hinataNodeConfigSchema = z.object({
  haWatch: z.boolean().default(true),
});
export type HinataNodeConfig = z.infer<typeof hinataNodeConfigSchema>;

export const launcherNodeConfigSchema = z.object({
  haWatch: z.boolean().default(false),
});
export type LauncherNodeConfig = z.infer<typeof launcherNodeConfigSchema>;

export const iotBleConfigSchema = z.object({
  enabled: z.boolean().default(true),
  /** Shop-unique beacon id (1..65535), auto-allocated by the server when enabled. */
  beaconId: z.number().int().min(1).max(65535).nullable().default(null),
  /** Calibrated RSSI at 1 m (dBm) advertised in the BLE packet. */
  txPower: z.number().int().min(-100).max(20).default(-59),
});
export type IotBleConfig = z.infer<typeof iotBleConfigSchema>;

export const iotNodeConfigSchema = z.object({
  haWatch: z.boolean().default(true),
  ble: iotBleConfigSchema.default({ enabled: true, beaconId: null, txPower: -59 }),
});
export type IotNodeConfig = z.infer<typeof iotNodeConfigSchema>;

export type NodeConfigByKind = {
  hinata_io: HinataNodeConfig;
  launcher: LauncherNodeConfig;
  iot: IotNodeConfig;
};

export type NodeConfig = NodeConfigByKind[NodeKind];

export function parseNodeConfig<K extends NodeKind>(kind: K, raw: unknown): NodeConfigByKind[K] {
  const input = isRecord(raw) ? raw : {};
  switch (kind) {
    case "hinata_io":
      return hinataNodeConfigSchema.parse(input) as NodeConfigByKind[K];
    case "launcher":
      return launcherNodeConfigSchema.parse(input) as NodeConfigByKind[K];
    case "iot":
      return iotNodeConfigSchema.parse(input) as NodeConfigByKind[K];
  }
}

export function safeParseNodeConfig(kind: NodeKind, raw: unknown) {
  const input = isRecord(raw) ? raw : {};
  switch (kind) {
    case "hinata_io":
      return hinataNodeConfigSchema.safeParse(input);
    case "launcher":
      return launcherNodeConfigSchema.safeParse(input);
    case "iot":
      return iotNodeConfigSchema.safeParse(input);
  }
}

// ---------------------------------------------------------------------------
// Server-pushed runtime configuration (`node.setConfig`)
// ---------------------------------------------------------------------------

export const programNameSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
export const launcherRootSchema = z.string().trim().min(1).max(512);

const httpsUrlSchema = z.string().trim().min(1).max(1024).refine((raw) => {
  try {
    return new URL(raw).protocol === "https:";
  } catch {
    return false;
  }
}, "必须使用有效的 https:// 地址");

export const launcherUpdateSourceSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("platform") }),
  z.object({ mode: z.literal("github") }),
  z.object({ mode: z.literal("mirror"), prefix: httpsUrlSchema }),
  z.object({ mode: z.literal("custom"), manifestUrl: httpsUrlSchema }),
]);
export type LauncherUpdateSource = z.infer<typeof launcherUpdateSourceSchema>;

/**
 * What a running game takes from a player's phone: the cabinet's card and coin
 * (whichever the resource has), or typing. A game that wants one does not want
 * the other on the same page.
 */
export const gameControlsSchema = z.enum(["cabinet", "text"]);
export type GameControls = z.infer<typeof gameControlsSchema>;

/** Who may start a game from the scanned page. Playing one that is already running is not decided here. */
export const gameAccessSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("none") }),
  z.object({ mode: z.literal("everyone") }),
  z.object({ mode: z.literal("groups"), groupIds: z.array(z.string().min(1).max(64)).min(1).max(20) }),
]);
export type GameAccess = z.infer<typeof gameAccessSchema>;

export const launcherProgramSchema = z.object({
  /** How the platform and the launcher refer to the program. Nobody is shown it. */
  name: programNameSchema,
  path: z.string().min(1).max(512),
  /** The game's name wherever it is shown; the identifier stands in without one. */
  title: z.string().trim().max(40).optional(),
  /** Absent is `cabinet`. */
  controls: gameControlsSchema.optional(),
  /** Absent is `none`. */
  access: gameAccessSchema.optional(),
  /** Game data pack directories (each holds folders with DataConfig.xml or data.conf). */
  dataDirs: z.array(launcherRootSchema).max(16).optional(),
});
export type LauncherProgram = z.infer<typeof launcherProgramSchema>;

export type LauncherRuntimeConfig = {
  default: string | null;
  programs: LauncherProgram[];
  allowedRoots?: string[];
  updateSource?: LauncherUpdateSource;
};

export type IotOutputPinConfig = {
  pin: number;
  activeLow: boolean;
  defaultPulseMs: number;
};

export type IotInputPinConfig = {
  pin: number;
  pull: "up" | "down" | "none";
  edge: "falling" | "rising" | "both";
  debounceMs: number;
};

export type IotRuntimeConfig = {
  ble: {
    enabled: boolean;
    beaconId: number | null;
    txPower: number;
  };
  gpio: {
    outputs: IotOutputPinConfig[];
    inputs: IotInputPinConfig[];
  };
};

export type NodeRuntimeConfig = LauncherRuntimeConfig | IotRuntimeConfig;

// ---------------------------------------------------------------------------
// Commands & RPC replies
// ---------------------------------------------------------------------------

export const MAX_HOST_FILE_BYTES = 512 * 1024;
export const MAX_HOST_PS_TIMEOUT_MS = 120_000;
export const DEFAULT_HOST_PS_TIMEOUT_MS = 15_000;

export const hostCommandSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("switch"), name: programNameSchema }),
  z.object({ action: z.literal("key"), key: z.number().int().min(1).max(65535), count: z.number().int().min(1).max(20).default(1) }),
  z.object({ action: z.literal("text"), text: z.string().min(1).max(2048) }),
  z.object({ action: z.literal("tasks.remove"), taskId: z.string().min(1).max(128) }),
  z.object({ action: z.literal("stop") }),
  z.object({ action: z.literal("tasks.list") }),
  z.object({ action: z.literal("tasks.retry"), taskId: z.string().min(1).max(128) }),
  z.object({ action: z.literal("maintenance.set"), enabled: z.boolean() }),
  z.object({ action: z.literal("log.read") }),
  z.object({ action: z.literal("update.check") }),
  z.object({
    action: z.literal("update.apply"),
    path: z.string().trim().min(1).max(1024).optional(),
    url: z.string().trim().min(1).max(2048).optional(),
    sha256: z.string().trim().regex(/^[0-9a-fA-F]{64}$/).optional(),
    signature: z.string().trim().min(1).max(256).optional(),
    force: z.boolean().default(false),
  }),
  z.object({ action: z.literal("screenshot"), monitor: z.number().int().min(0).max(15).optional() }),
  z.object({ action: z.literal("reboot") }),
  z.object({ action: z.literal("shutdown") }),
  z.object({ action: z.literal("fs.list"), path: z.string().min(1).max(1024) }),
  z.object({
    action: z.literal("fs.read"),
    path: z.string().min(1).max(1024),
    encoding: z.enum(["utf8", "base64"]).default("utf8"),
  }),
  z.object({
    action: z.literal("fs.write"),
    path: z.string().min(1).max(1024),
    content: z.string().max(750_000),
    encoding: z.enum(["utf8", "base64"]).default("utf8"),
    createDirs: z.boolean().default(false),
  }),
  z.object({
    action: z.literal("fs.mkdir"),
    path: z.string().min(1).max(1024),
    recursive: z.boolean().default(true),
  }),
  z.object({
    action: z.literal("fs.rename"),
    from: z.string().min(1).max(1024),
    to: z.string().min(1).max(1024),
    overwrite: z.boolean().default(false),
  }),
  z.object({
    action: z.literal("fs.copy"),
    from: z.string().min(1).max(1024),
    to: z.string().min(1).max(1024),
    overwrite: z.boolean().default(false),
  }),
  z.object({
    action: z.literal("fs.delete"),
    path: z.string().min(1).max(1024),
    recursive: z.boolean().default(false),
  }),
  z.object({
    action: z.literal("powershell"),
    script: z.string().min(1).max(32_768),
    cwd: z.string().min(1).max(1024).optional(),
    timeoutMs: z.number().int().min(1_000).max(MAX_HOST_PS_TIMEOUT_MS).default(DEFAULT_HOST_PS_TIMEOUT_MS),
    shell: z.enum(["powershell", "pwsh"]).default("powershell"),
  }),
  z.object({
    action: z.literal("download.inspect"),
    source: z.string().trim().min(1).max(2048),
    destDir: z.string().min(1).max(1024),
  }),
  z.object({
    action: z.literal("download.start"),
    source: z.string().trim().min(1).max(2048),
    destDir: z.string().min(1).max(1024),
    conflict: z.enum(["skip", "overwrite"]).default("skip"),
    fileIds: z.array(z.string().min(1).max(512)).max(2000).optional(),
    filename: z.string().trim().min(1).max(255).optional(),
  }),
  z.object({
    action: z.literal("download.status"),
    taskId: z.string().min(1).max(128).optional(),
  }),
  z.object({
    action: z.literal("download.captcha"),
    taskId: z.string().min(1).max(128),
    ticket: z.string().min(1).max(2048),
    randstr: z.string().max(256).default(""),
  }),
  z.object({
    action: z.literal("download.cancel"),
    taskId: z.string().min(1).max(128).optional(),
  }),
  z.object({
    action: z.literal("archive.extract"),
    path: z.string().min(1).max(1024),
    destDir: z.string().min(1).max(1024).optional(),
    conflict: z.enum(["skip", "overwrite"]).default("skip"),
    password: z.string().max(256).optional(),
    smart: z.boolean().optional(),
    autoPlace: z.boolean().optional(),
  }),
  z.object({
    action: z.literal("archive.smartApply"),
    taskId: z.string().min(1).max(128),
    placements: z.array(z.object({
      packageId: z.string().min(1).max(64),
      destDir: z.string().trim().min(1).max(1024),
      folderName: z.string().trim().min(1).max(255).optional(),
    })).min(1).max(256),
    conflict: z.enum(["skip", "overwrite"]).default("skip"),
    cleanup: z.boolean().default(true),
  }),
  z.object({
    action: z.literal("archive.smartDiscard"),
    taskId: z.string().min(1).max(128).optional(),
  }),
  z.object({
    action: z.literal("archive.status"),
    taskId: z.string().min(1).max(128).optional(),
  }),
  z.object({
    action: z.literal("archive.cancel"),
    taskId: z.string().min(1).max(128).optional(),
  }),
]);
export type HostCommand = z.infer<typeof hostCommandSchema>;

export type NodeCallReply = { ok: boolean; result?: unknown; error?: string };

export type HaWatchPayload = {
  term: number;
  connections: Array<{ id: string; urls: string[]; token: string; entities: string[] }>;
};

// ---------------------------------------------------------------------------
// Wire-format encoders (Server -> Node)
// ---------------------------------------------------------------------------

export function encodeNodeConfig(kind: NodeKind, config: NodeRuntimeConfig): string | null {
  if (kind === "hinata_io") return null;
  return JSON.stringify({ jsonrpc: "2.0", method: "node.setConfig", params: config });
}

export function encodeNodeCommand(
  kind: NodeKind,
  input: { id: string; method: string; params: Record<string, unknown>; expiresAt: number },
): string {
  if (kind === "hinata_io" && input.method === "key.press") {
    return JSON.stringify({
      action: "KEY_PRESS",
      body: {
        key: input.params.key,
        count: input.params.count ?? 1,
        message_id: input.id,
        expires_at: input.expiresAt,
      },
    });
  }
  return JSON.stringify({
    jsonrpc: "2.0",
    id: input.id,
    method: input.method,
    params: { ...input.params, expires_at: input.expiresAt },
  });
}

export function encodeNodeHaWatch(kind: NodeKind, watch: HaWatchPayload | null): string {
  if (kind === "hinata_io") {
    return JSON.stringify(watch ? { action: "HA_WATCH", body: watch } : { action: "HA_UNWATCH", body: {} });
  }
  return JSON.stringify(
    watch
      ? { jsonrpc: "2.0", method: "ha.watch", params: watch }
      : { jsonrpc: "2.0", method: "ha.unwatch", params: {} },
  );
}

// ---------------------------------------------------------------------------
// Wire-format decoder (Node -> Server)
// ---------------------------------------------------------------------------

export type GpioEventMessage = {
  pin: number;
  edge: "pulse" | "falling" | "rising" | "high" | "low";
  count: number;
  value?: number;
};

export type DownloadEventMessage = {
  taskId: string;
  status: "completed" | "failed" | "captcha_required";
  kind: "qq_flash" | "https";
  title: string;
  destDir: string;
  totalFiles: number;
  completedFiles: number;
  skippedFiles: number;
  failedFiles: number;
  totalBytes: number;
  downloadedBytes: number;
  error?: string | null;
};

export type ArchiveEventMessage = {
  taskId: string;
  status: "completed" | "failed";
  format: "opt" | "app" | "zip" | "7z";
  name: string;
  sourcePath: string;
  destDir: string;
  extractedFiles: number;
  skippedFiles: number;
  totalBytes: number;
  extractedBytes: number;
  error?: string | null;
};

export type NodeHelloMessage = {
  version: string | null;
  model: string | null;
};

export type NodeHeartbeatMessage = {
  maintenance?: boolean;
  program?: string | null;
  uptimeSec?: number | null;
  ha?: HaHealth[];
};

export type NodeInbound =
  | { kind: "rpc_reply"; id: string; result?: unknown; error?: { code?: number; message: string } }
  | { kind: "io_hello"; hello: ClientHello }
  | { kind: "node_hello"; hello: NodeHelloMessage }
  | { kind: "io_heartbeat"; ha: HaHealth[]; cabinet: CabinetSnapshot | null; readers: IoReader[] | null }
  | { kind: "node_heartbeat"; heartbeat: NodeHeartbeatMessage }
  | { kind: "cabinet"; snapshot: CabinetSnapshot }
  | { kind: "readers"; readers: IoReader[]; change: { signal: string; reader: IoReader } | null }
  | { kind: "ha_report"; report: HaReport }
  | { kind: "gpio_event"; event: GpioEventMessage }
  | { kind: "download_event"; event: DownloadEventMessage }
  | { kind: "archive_event"; event: ArchiveEventMessage }
  | { kind: "game_restarted"; program: string }
  | { kind: "io_event"; event: IoEvent };

function parseHaHealthList(raw: unknown): HaHealth[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const ha: HaHealth[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.term !== "number" || typeof item.connection !== "string" || typeof item.connected !== "boolean") {
      continue;
    }
    ha.push({
      term: item.term,
      connection: item.connection,
      connected: item.connected,
      error: typeof item.error === "string" ? item.error : null,
    });
  }
  return ha;
}

export function parseNodeMessage(kind: NodeKind, raw: string): NodeInbound | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;

  // JSON-RPC reply (shared across hinata_io, launcher, iot)
  if (typeof parsed.id === "string" && !("method" in parsed) && !("action" in parsed)) {
    const err = isRecord(parsed.error)
      ? {
          ...(typeof parsed.error.code === "number" ? { code: parsed.error.code } : {}),
          message: typeof parsed.error.message === "string" ? parsed.error.message : "节点返回错误",
        }
      : undefined;
    return { kind: "rpc_reply", id: parsed.id, ...(err ? { error: err } : { result: parsed.result }) };
  }

  if (kind === "hinata_io") {
    const hello = parseClientHello(parsed);
    if (hello) return { kind: "io_hello", hello };
    const heartbeat = parseHeartbeat(parsed);
    if (heartbeat) return { kind: "io_heartbeat", ...heartbeat };
    const books = parseCabinetEvent(parsed);
    if (books) return { kind: "cabinet", snapshot: books };
    const readers = parseReadersEvent(parsed);
    if (readers) return { kind: "readers", ...readers };
    const report = parseHaStates(parsed);
    if (report) return { kind: "ha_report", report };
    const event = parseIoEvent(raw);
    if (event) return { kind: "io_event", event };
    return null;
  }

  // Unified JSON-RPC 2.0 notifications for `launcher` and `iot`
  if (parsed.method === "node.hello") {
    const params = isRecord(parsed.params) ? parsed.params : {};
    return {
      kind: "node_hello",
      hello: {
        version: typeof params.version === "string" && params.version.trim() ? params.version.trim().slice(0, 64) : null,
        model: typeof params.model === "string" && params.model.trim() ? params.model.trim().slice(0, 64) : null,
      },
    };
  }

  if (parsed.method === "node.heartbeat") {
    const params = isRecord(parsed.params) ? parsed.params : {};
    const ha = parseHaHealthList(params.ha);
    return {
      kind: "node_heartbeat",
      heartbeat: {
        ...(kind === "launcher" && typeof params.maintenance === "boolean" ? { maintenance: params.maintenance } : {}),
        ...("program" in params ? { program: typeof params.program === "string" ? params.program.slice(0, 64) : null } : {}),
        ...(typeof params.uptime_s === "number" && Number.isFinite(params.uptime_s) ? { uptimeSec: params.uptime_s } : {}),
        ...(ha !== undefined ? { ha } : {}),
      },
    };
  }

  // HA state reports from IoT / other JSON-RPC nodes share the same parser as IO (`ha.states` / `ha.status`)
  const report = parseHaStates(parsed);
  if (report) return { kind: "ha_report", report };

  if (kind === "iot" && parsed.method === "event.gpio") {
    const params = isRecord(parsed.params) ? parsed.params : {};
    const pin = params.pin;
    if (typeof pin !== "number" || !Number.isInteger(pin) || pin < 0 || pin > 255) return null;
    const rawEdge = typeof params.edge === "string" ? params.edge : "pulse";
    const edge =
      rawEdge === "pulse" || rawEdge === "falling" || rawEdge === "rising" || rawEdge === "high" || rawEdge === "low"
        ? rawEdge
        : "pulse";
    const count =
      typeof params.count === "number" && Number.isInteger(params.count) && params.count >= 1 && params.count <= 100
        ? params.count
        : 1;
    const value = typeof params.value === "number" ? params.value : undefined;
    return { kind: "gpio_event", event: { pin, edge, count, ...(value !== undefined ? { value } : {}) } };
  }

  if (kind === "launcher" && parsed.method === "event.download") {
    const params = isRecord(parsed.params) ? parsed.params : {};
    const status = params.status;
    if (status !== "completed" && status !== "failed" && status !== "captcha_required") return null;
    const taskId = typeof params.taskId === "string" && params.taskId.trim() ? params.taskId.trim().slice(0, 128) : null;
    if (!taskId) return null;
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : 0);
    return {
      kind: "download_event",
      event: {
        taskId,
        status,
        kind: params.kind === "https" ? "https" : "qq_flash",
        title: typeof params.title === "string" && params.title.trim() ? params.title.trim().slice(0, 256) : "远程文件",
        destDir: typeof params.destDir === "string" ? params.destDir.slice(0, 512) : "",
        totalFiles: num(params.totalFiles),
        completedFiles: num(params.completedFiles),
        skippedFiles: num(params.skippedFiles),
        failedFiles: num(params.failedFiles),
        totalBytes: num(params.totalBytes),
        downloadedBytes: num(params.downloadedBytes),
        ...(typeof params.error === "string" && params.error.trim() ? { error: params.error.trim().slice(0, 512) } : {}),
      },
    };
  }

  if (kind === "launcher" && parsed.method === "event.gameRestarted") {
    const params = isRecord(parsed.params) ? parsed.params : {};
    const program = typeof params.program === "string" && params.program.trim() ? params.program.trim().slice(0, 64) : null;
    if (!program) return null;
    return { kind: "game_restarted", program };
  }

  if (kind === "launcher" && parsed.method === "event.archive") {
    const params = isRecord(parsed.params) ? parsed.params : {};
    const status = params.status;
    if (status !== "completed" && status !== "failed") return null;
    const taskId = typeof params.taskId === "string" && params.taskId.trim() ? params.taskId.trim().slice(0, 128) : null;
    if (!taskId) return null;
    const rawFormat = params.format;
    const format =
      rawFormat === "opt" || rawFormat === "app" || rawFormat === "zip" || rawFormat === "7z"
        ? rawFormat
        : "zip";
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : 0);
    return {
      kind: "archive_event",
      event: {
        taskId,
        status,
        format,
        name: typeof params.name === "string" && params.name.trim() ? params.name.trim().slice(0, 256) : "压缩包",
        sourcePath: typeof params.sourcePath === "string" ? params.sourcePath.slice(0, 512) : "",
        destDir: typeof params.destDir === "string" ? params.destDir.slice(0, 512) : "",
        extractedFiles: num(params.extractedFiles),
        skippedFiles: num(params.skippedFiles),
        totalBytes: num(params.totalBytes),
        extractedBytes: num(params.extractedBytes),
        ...(typeof params.error === "string" && params.error.trim() ? { error: params.error.trim().slice(0, 512) } : {}),
      },
    };
  }

  return null;
}

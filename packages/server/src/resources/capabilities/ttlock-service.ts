import type { D1DatabaseLike } from "@prism/adapter-d1";
import { createD1Executor } from "@prism/adapter-d1";
import { normalizeTTLockConnectionConfig, type TTLockConnectionConfig } from "@prism/application";
import { createDeviceEventRepository } from "@prism/storage-sql";
import type { Env } from "../../bindings.js";
import {
  TTLOCK_LOW_BATTERY_THRESHOLD,
  TTLockClient,
  parseTTLockFeatures,
  type TTLockFeatures,
  type TTLockPassageModeConfig,
} from "../../hardware/ttlock.js";
import { createDeviceBus } from "./bus.js";

export const TTLOCK_TIMEOUT_MS = 35_000;
export const DOOR_CLOUD_CACHE_TTL_MS = 15 * 60_000;
export const DOOR_LIVE_BATTERY_COOLDOWN_MS = 60_000;
export const DOOR_OPEN_STATE_COOLDOWN_MS = 15_000;

export type DoorSummaryState = {
  lockId: number;
  lockAlias: string | null;
  lockMac: string | null;
  electricQuantity: number | null;
  electricUpdatedAt: string | null;
  liveBatteryQueriedAt: string | null;
  hasGateway: boolean | null;
  openState: "locked" | "unlocked" | "unknown" | null;
  openStateUpdatedAt: string | null;
  passageMode: TTLockPassageModeConfig | null;
  featureValue: string | null;
  modelNum: string | null;
  firmwareRevision: string | null;
  syncedAt: string | null;
};

export type DoorSummaryView = DoorSummaryState & {
  lowBattery: boolean;
  features: TTLockFeatures | null;
};

/** Whether a shop's TTLock config has enough credentials to call the cloud API. */
export function hasTTLockCredentials(connection: TTLockConnectionConfig): boolean {
  return Boolean(
    connection.clientId &&
      (connection.accessToken ||
        connection.refreshToken ||
        (connection.clientSecret && connection.appAccount && connection.appPwd)),
  );
}

/** Read and normalize a shop's TTLock connection settings from `app_settings`. */
export async function readShopTTLockConnection(
  db: D1DatabaseLike,
  shopId: string,
): Promise<TTLockConnectionConfig> {
  const row = await db
    .prepare("SELECT value_json FROM app_settings WHERE shop_id=? AND key='devices.ttlock_connection'")
    .bind(shopId)
    .first<{ value_json: string }>();
  if (!row) return normalizeTTLockConnectionConfig(undefined);
  try {
    return normalizeTTLockConnectionConfig(JSON.parse(row.value_json));
  } catch {
    return normalizeTTLockConnectionConfig(undefined);
  }
}

/** Instantiate a `TTLockClient` scoped to one shop (or an unsaved override for connection testing). */
export async function createShopTTLockClient(input: {
  db: D1DatabaseLike;
  shopId: string;
  fetcher?: typeof fetch;
  now?: () => Date;
  busyRetryDelayMs?: number;
  connectionOverride?: TTLockConnectionConfig;
}): Promise<{ client: TTLockClient; connection: TTLockConnectionConfig }> {
  const connection = input.connectionOverride ?? (await readShopTTLockConnection(input.db, input.shopId));
  const fetcher = input.fetcher ?? fetch;
  const now = input.now ?? (() => new Date());
  const client = new TTLockClient({
    connection,
    fetcher: (url, init) =>
      fetcher(url, {
        ...init,
        signal: init?.signal ?? AbortSignal.timeout(TTLOCK_TIMEOUT_MS),
      }),
    now,
    ...(input.busyRetryDelayMs !== undefined ? { busyRetryDelayMs: input.busyRetryDelayMs } : {}),
    ...(input.connectionOverride
      ? {}
      : {
          onConnectionUpdated: async (value) => {
            await input.db
              .prepare(
                `INSERT INTO app_settings (shop_id, key, value_json, updated_at)
                 VALUES (?, 'devices.ttlock_connection', ?, ?)
                 ON CONFLICT(shop_id, key) DO UPDATE SET
                   value_json = excluded.value_json,
                   updated_at = excluded.updated_at`,
              )
              .bind(input.shopId, JSON.stringify(value), now().toISOString())
              .run();
          },
        }),
  });
  return { client, connection };
}

function parseDoorSummary(raw: string): DoorSummaryState | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const rec = parsed as Partial<DoorSummaryState>;
    if (typeof rec.lockId !== "number" || !Number.isInteger(rec.lockId) || rec.lockId <= 0) return null;
    return {
      lockId: rec.lockId,
      lockAlias: typeof rec.lockAlias === "string" ? rec.lockAlias : null,
      lockMac: typeof rec.lockMac === "string" ? rec.lockMac : null,
      electricQuantity: typeof rec.electricQuantity === "number" ? rec.electricQuantity : null,
      electricUpdatedAt: typeof rec.electricUpdatedAt === "string" ? rec.electricUpdatedAt : null,
      liveBatteryQueriedAt: typeof rec.liveBatteryQueriedAt === "string" ? rec.liveBatteryQueriedAt : null,
      hasGateway: typeof rec.hasGateway === "boolean" ? rec.hasGateway : null,
      openState:
        rec.openState === "locked" || rec.openState === "unlocked" || rec.openState === "unknown"
          ? rec.openState
          : null,
      openStateUpdatedAt: typeof rec.openStateUpdatedAt === "string" ? rec.openStateUpdatedAt : null,
      passageMode:
        rec.passageMode && typeof rec.passageMode === "object"
          ? {
              enabled: rec.passageMode.enabled === true,
              ...(rec.passageMode.advanced === true ? { advanced: true } : {}),
              isAllDay: rec.passageMode.isAllDay !== false,
              startMinutes: typeof rec.passageMode.startMinutes === "number" ? rec.passageMode.startMinutes : null,
              endMinutes: typeof rec.passageMode.endMinutes === "number" ? rec.passageMode.endMinutes : null,
              weekDays: Array.isArray(rec.passageMode.weekDays)
                ? rec.passageMode.weekDays.filter((d): d is number => typeof d === "number" && Number.isInteger(d))
                : [],
            }
          : null,
      featureValue: typeof rec.featureValue === "string" ? rec.featureValue : null,
      modelNum: typeof rec.modelNum === "string" ? rec.modelNum : null,
      firmwareRevision: typeof rec.firmwareRevision === "string" ? rec.firmwareRevision : null,
      syncedAt: typeof rec.syncedAt === "string" ? rec.syncedAt : null,
    };
  } catch {
    return null;
  }
}

export function emptyDoorSummary(lockId: number): DoorSummaryState {
  return {
    lockId,
    lockAlias: null,
    lockMac: null,
    electricQuantity: null,
    electricUpdatedAt: null,
    liveBatteryQueriedAt: null,
    hasGateway: null,
    openState: null,
    openStateUpdatedAt: null,
    passageMode: null,
    featureValue: null,
    modelNum: null,
    firmwareRevision: null,
    syncedAt: null,
  };
}

/** Read one door's cached `device_state` summary without touching TTLock Cloud. */
export async function readDoorSummary(
  db: D1DatabaseLike,
  shopId: string,
  deviceId: string,
): Promise<DoorSummaryState | null> {
  const row = await db
    .prepare(
      "SELECT value_json FROM device_state WHERE shop_id = ? AND device_id = ? AND capability = 'door' AND key = 'summary'",
    )
    .bind(shopId, deviceId)
    .first<{ value_json: string }>();
  return row ? parseDoorSummary(row.value_json) : null;
}

/** Batch-read cached `door/summary` state for a list of door resource IDs. */
export async function readDoorSummaries(
  db: D1DatabaseLike,
  shopId: string,
  deviceIds: readonly string[],
): Promise<Map<string, DoorSummaryState>> {
  const map = new Map<string, DoorSummaryState>();
  if (!deviceIds.length) return map;
  const rows = (
    await db
      .prepare(
        `SELECT device_id, value_json FROM device_state
         WHERE shop_id = ? AND capability = 'door' AND key = 'summary'
           AND device_id IN (SELECT value FROM json_each(?))`,
      )
      .bind(shopId, JSON.stringify(deviceIds))
      .all<{ device_id: string; value_json: string }>()
  ).results;
  for (const row of rows) {
    const summary = parseDoorSummary(row.value_json);
    if (summary) map.set(row.device_id, summary);
  }
  return map;
}

/** Quietly merge partial updates into a door's cached `device_state` (`door/summary`) through the DeviceBus. */
export async function mergeDoorSummary(
  runtime: { db: D1DatabaseLike; env: Env; shopId: string; now?: () => Date },
  deviceId: string,
  lockId: number,
  patch: Partial<Omit<DoorSummaryState, "lockId">>,
  options?: { onLowBattery?: (electricQuantity: number) => Promise<void> | void },
): Promise<DoorSummaryState> {
  const existing = await readDoorSummary(runtime.db, runtime.shopId, deviceId);
  const base = existing && existing.lockId === lockId ? existing : emptyDoorSummary(lockId);
  const next: DoorSummaryState = { ...base, lockId };
  for (const [key, value] of Object.entries(patch) as [keyof Omit<DoorSummaryState, "lockId">, unknown][]) {
    if (value !== undefined) {
      (next as Record<string, unknown>)[key] = value;
    }
  }
  const bus = createDeviceBus({
    events: createDeviceEventRepository(createD1Executor(runtime.db, runtime.shopId)),
    now: runtime.now ?? (() => new Date()),
    id: () => crypto.randomUUID(),
    runners: {},
    readers: {},
  });
  await bus.reportMany([
    {
      device: { id: deviceId },
      capability: "door",
      key: "summary",
      value: next,
      at: runtime.now?.() ?? new Date(),
      quiet: true,
    },
  ]);
  const wasLow =
    existing !== null &&
    existing.lockId === lockId &&
    existing.electricQuantity !== null &&
    existing.electricQuantity <= TTLOCK_LOW_BATTERY_THRESHOLD;
  if (
    !wasLow &&
    next.electricQuantity !== null &&
    next.electricQuantity <= TTLOCK_LOW_BATTERY_THRESHOLD
  ) {
    await options?.onLowBattery?.(next.electricQuantity);
  }
  return next;
}

export function isSummaryStale(summary: DoorSummaryState | null, nowMs = Date.now()): boolean {
  if (!summary?.syncedAt) return true;
  const syncedMs = Date.parse(summary.syncedAt);
  return !Number.isFinite(syncedMs) || nowMs - syncedMs >= DOOR_CLOUD_CACHE_TTL_MS;
}

export function presentDoorSummary(summary: DoorSummaryState): DoorSummaryView {
  return {
    ...summary,
    lowBattery: summary.electricQuantity !== null && summary.electricQuantity <= TTLOCK_LOW_BATTERY_THRESHOLD,
    features: parseTTLockFeatures(summary.featureValue),
  };
}

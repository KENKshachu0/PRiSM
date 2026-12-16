import { createD1Executor, type D1DatabaseLike } from "@prism/adapter-d1";
import {
  describeEventDisplay,
  describeEventEffects,
  eventLogCategoryNames,
  type DeviceEvent,
  type DeviceEventScope,
  type EventLogCategory,
} from "@prism/core";
import { createDeviceEventRepository, RECORDED_HISTORY_EVENT } from "@prism/storage-sql";
import { effectResourceIds, resolveEffectLabelContext } from "./effect-context.js";
import { jsonError } from "../http.js";
import { resolveShopPlayerDisplayNames } from "../resources/player-names.js";

export type OperationHistoryCategory = "all" | EventLogCategory;

const VALID_SCOPES = new Set<string>(["all", "non_resource", "resource"]);
const VALID_CATEGORIES = new Set<string>(["all", "checkout", "session", "wallet", "redeem", "device", "shop"]);

export type ShopOperationEventsQuery = {
  scope?: string;
  resourceId?: string;
  category?: string;
  capability?: string;
  names?: readonly string[] | string;
  playerId?: string;
  onlyEffects?: string | boolean;
  from?: string;
  to?: string;
  limit?: string | number;
  before?: string;
};

/** Clamp event page size query parameter to `[1, 200]`, defaulting to `50`. */
export function clampEventLimit(raw: string | number | undefined): number {
  const parsed = Number(raw ?? 50);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(Math.min(Math.max(parsed, 1), 200)) : 50;
}

function parseIsoTimestamp(raw: string | undefined, label: string): Date | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    jsonError(400, `无效的${label}时间`, "INVALID_FILTER");
  }
  return parsed;
}

function parseEventNames(raw: readonly string[] | string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const list = (typeof raw === "string" ? raw.split(",") : raw)
    .map((item) => item.trim())
    .filter(Boolean);
  if (!list.length) return undefined;
  if (list.length > 50) {
    jsonError(400, "事件名筛选数量超出上限", "INVALID_FILTER");
  }
  return [...new Set(list)];
}

/** Query shop-wide operation history with validated scope, category, resource, player, time-range, name, and cursor filters. */
export async function listShopOperationEvents(
  db: D1DatabaseLike,
  shopId: string,
  query: ShopOperationEventsQuery,
) {
  const scope = (query.scope?.trim() || "all") as DeviceEventScope;
  if (!VALID_SCOPES.has(scope)) {
    jsonError(400, "无效的记录范围筛选", "INVALID_FILTER");
  }
  const category = (query.category?.trim() || "all") as OperationHistoryCategory;
  if (!VALID_CATEGORIES.has(category)) {
    jsonError(400, "无效的记录分类筛选", "INVALID_FILTER");
  }
  const resourceId = query.resourceId?.trim() || undefined;
  if (scope === "non_resource" && resourceId) {
    jsonError(400, "非资源筛选不能同时指定资源", "INVALID_FILTER");
  }
  const before = query.before?.trim() || undefined;
  if (before && before.length > 200) {
    jsonError(400, "无效的记录游标", "INVALID_CURSOR");
  }
  const from = parseIsoTimestamp(query.from, "开始");
  const to = parseIsoTimestamp(query.to, "结束");
  if (from && to && from > to) {
    jsonError(400, "开始时间不能晚于结束时间", "INVALID_FILTER");
  }
  const requestedNames = parseEventNames(query.names);
  const limit = clampEventLimit(query.limit);
  const capability = query.capability?.trim() || undefined;
  const playerId = query.playerId?.trim() || undefined;
  const onlyEffects = query.onlyEffects === true || query.onlyEffects === "1" || query.onlyEffects === "true";

  let effectiveNames: readonly string[] | undefined = requestedNames;
  if (category !== "all" && category !== "device") {
    const categoryNames = eventLogCategoryNames[category];
    if (requestedNames) {
      const allowed = new Set(categoryNames);
      effectiveNames = requestedNames.filter((name) => allowed.has(name));
      if (!effectiveNames.length) {
        return { nextCursor: null, events: [] };
      }
    } else {
      effectiveNames = categoryNames;
    }
  }

  const events = await createDeviceEventRepository(createD1Executor(db, shopId)).listShopEvents!({
    scope,
    ...(resourceId ? { deviceId: resourceId } : {}),
    ...(capability ? { capability } : {}),
    ...(playerId ? { playerId } : {}),
    ...(onlyEffects ? { onlyEffects: true } : {}),
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
    excludeNames: [RECORDED_HISTORY_EVENT],
    ...(category === "device" ? { excludeCapabilities: ["shop", "occupancy", "config"] } : {}),
    ...(effectiveNames ? { names: effectiveNames } : {}),
    limit: limit + 1,
    ...(before ? { before } : {}),
  });

  return presentOperationEvents(db, shopId, events, limit);
}

/**
 * Format events for merchant UI/API: resolve resource, player, staff, and effect
 * entity names in batch. When `currentDeviceId` is provided (per-resource history),
 * events targeting that resource omit `device` to keep the historical contract.
 */
export async function presentOperationEvents(
  db: D1DatabaseLike,
  shopId: string,
  events: readonly DeviceEvent[],
  limit: number,
  currentDeviceId?: string,
) {
  const page = events.slice(0, limit);
  const pointedAt = page.flatMap((event) => (event.effects ?? []).flatMap(effectResourceIds));
  const resourceIds = [...new Set(
    [
      ...page.flatMap((event) => [event.deviceId, event.via?.resourceId ?? null]),
      ...pointedAt,
    ].filter((id): id is string => !!id),
  )];
  const [machineRows, botRows] = resourceIds.length
    ? await Promise.all([
        db
          .prepare("SELECT id, name FROM machines WHERE shop_id=? AND id IN (SELECT value FROM json_each(?))")
          .bind(shopId, JSON.stringify(resourceIds))
          .all<{ id: string; name: string }>(),
        db
          .prepare("SELECT id, name FROM shop_bots WHERE shop_id=? AND id IN (SELECT value FROM json_each(?))")
          .bind(shopId, JSON.stringify(resourceIds))
          .all<{ id: string; name: string }>()
          .catch(() => ({ results: [] as { id: string; name: string }[] })),
      ])
    : [{ results: [] as { id: string; name: string }[] }, { results: [] as { id: string; name: string }[] }];
  const names = new Map<string, string>();
  for (const row of botRows.results) names.set(row.id, row.name);
  for (const row of machineRows.results) names.set(row.id, row.name);
  const named = (id: string | null | undefined) =>
    id && id !== currentDeviceId ? { id, name: names.get(id) ?? null } : null;
  const effectContext = await resolveEffectLabelContext(db, shopId, page, names);

  const playerOf = (event: DeviceEvent) =>
    event.playerId ?? (typeof event.payload.forPlayerId === "string" ? event.payload.forPlayerId : null);
  const playerIds = [...new Set(page.map(playerOf).filter((id): id is string => !!id))];
  const players = await resolveShopPlayerDisplayNames(db, shopId, playerIds);

  const staffIds = [...new Set(page.map((event) => event.staffId).filter((id): id is string => !!id))];
  const staffNames = new Map<string, string | null>();
  if (staffIds.length) {
    // Device actions recorded by web staff use `user:<userId>` while shop facts use `staffId`
    // (often `account:<userId>` or a staff_users.id). Resolve both gracefully.
    const lookupIds = [
      ...new Set(
        staffIds.flatMap((id) => (id.startsWith("user:") ? [id, `account:${id.slice(5)}`] : [id])),
      ),
    ];
    const staffRows = await db
      .prepare("SELECT id, display_name FROM staff_users WHERE shop_id=? AND id IN (SELECT value FROM json_each(?))")
      .bind(shopId, JSON.stringify(lookupIds))
      .all<{ id: string; display_name: string | null }>()
      .catch(() => ({ results: [] as { id: string; display_name: string | null }[] }));
    const byLookup = new Map(staffRows.results.map((row) => [row.id, row.display_name]));
    for (const id of staffIds) {
      const resolved = byLookup.get(id) ?? (id.startsWith("user:") ? byLookup.get(`account:${id.slice(5)}`) : undefined);
      if (resolved !== undefined) staffNames.set(id, resolved);
    }
  }

  return {
    nextCursor: events.length > limit ? page.at(-1)!.id : null,
    events: page.map((event) => {
      const playerId = playerOf(event);
      return {
        id: event.id,
        device: named(event.deviceId),
        player: playerId ? { id: playerId, name: players.get(playerId) ?? null } : null,
        // An administrator who works at no shop has no staff record; the event kept their account's name.
        staff: event.staffId
          ? { id: event.staffId, name: staffNames.get(event.staffId) ?? (typeof event.payload.operatorName === "string" ? event.payload.operatorName : null) }
          : null,
        via: event.via ? { channel: event.via.channel, resource: named(event.via.resourceId) } : null,
        capability: event.capability,
        kind: event.kind,
        name: event.name,
        origin: event.origin,
        operationId: event.operationId,
        parentOperationId: event.parentOperationId,
        at: event.occurredAt.toISOString(),
        payload: event.payload,
        display: describeEventDisplay({
          kind: event.kind,
          name: event.name,
          capability: event.capability,
          payload: event.payload,
        }),
        ...(event.effects?.length ? { effects: describeEventEffects(event.effects, effectContext) } : {}),
      };
    }),
  };
}

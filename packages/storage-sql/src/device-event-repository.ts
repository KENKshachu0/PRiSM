import type {
  DeviceEvent,
  DeviceEventChannel,
  DeviceEventRepository,
  DeviceOperation,
  DeviceRecord,
  DeviceStateValue,
  ListShopEventsInput,
} from "@prism/core";
import type { SqlExecutor, SqlStatement, SqlValue } from "./repositories";
import { ORDER_EVENT_NAMES, ORDER_EVENTS_CONDITION } from "./device-event-schema";
import { sqlShop } from "./shop-scope";

type EventRow = {
  id: string;
  device_id: string | null;
  capability: string;
  kind: DeviceEvent["kind"];
  name: string;
  operation_id: string | null;
  parent_operation_id: string | null;
  origin: DeviceEvent["origin"];
  player_id: string | null;
  staff_id: string | null;
  payload_json: string;
  occurred_at: string;
  via: string | null;
  via_resource_id: string | null;
  effects_json: string | null;
};

const eventColumns =
  "id, device_id, capability, kind, name, operation_id, parent_operation_id, origin, player_id, staff_id, payload_json, occurred_at, via, via_resource_id, effects_json";

type OperationRow = {
  id: string;
  device_id: string | null;
  capability: string;
  action: string;
  parent_id: string | null;
  player_id: string | null;
  staff_id: string | null;
  status: DeviceOperation["status"];
  counts_as_play: number;
  failure: string | null;
  payload_json: string;
  requested_at: string;
  settled_at: string | null;
};

type StateRow = {
  device_id: string;
  capability: string;
  key: string;
  value_json: string;
  authority: DeviceStateValue["authority"];
  event_id: string | null;
  changed_at: string;
};

const operationColumns =
  "id, device_id, capability, action, parent_id, player_id, staff_id, status, counts_as_play, failure, payload_json, requested_at, settled_at";

function parseObject(value: string | null): Record<string, unknown> {
  if (!value) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function parseValue(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function toEvent(row: EventRow): DeviceEvent {
  return {
    id: row.id,
    deviceId: row.device_id,
    capability: row.capability,
    kind: row.kind,
    name: row.name,
    operationId: row.operation_id,
    parentOperationId: row.parent_operation_id,
    origin: row.origin,
    playerId: row.player_id,
    staffId: row.staff_id,
    payload: parseObject(row.payload_json),
    occurredAt: new Date(row.occurred_at),
    via: row.via ? { channel: row.via as DeviceEventChannel, resourceId: row.via_resource_id } : null,
    ...(row.effects_json ? { effects: JSON.parse(row.effects_json) as DeviceEvent["effects"] } : {}),
  };
}

function eventParams(event: DeviceEvent) {
  return [
    event.id,
    event.deviceId,
    event.capability,
    event.kind,
    event.name,
    event.operationId,
    event.parentOperationId,
    event.origin,
    event.playerId,
    event.staffId,
    JSON.stringify(event.payload),
    event.occurredAt.toISOString(),
    event.via?.channel ?? null,
    event.via?.resourceId ?? null,
    event.effects?.length ? JSON.stringify(event.effects) : null,
  ];
}

function toOperation(row: OperationRow): DeviceOperation {
  return {
    id: row.id,
    deviceId: row.device_id,
    capability: row.capability,
    action: row.action,
    parentId: row.parent_id,
    playerId: row.player_id,
    staffId: row.staff_id,
    status: row.status,
    countsAsPlay: row.counts_as_play === 1,
    failure: row.failure,
    payload: parseObject(row.payload_json),
    requestedAt: new Date(row.requested_at),
    settledAt: row.settled_at ? new Date(row.settled_at) : null,
  };
}

function toState(row: StateRow): DeviceStateValue {
  return {
    deviceId: row.device_id,
    capability: row.capability,
    key: row.key,
    value: parseValue(row.value_json),
    authority: row.authority,
    eventId: row.event_id,
    changedAt: new Date(row.changed_at),
    observedAt: new Date(row.changed_at),
  };
}

/** What staff say of an order afterwards, naming it in `payload.orderEventId`. */
export const ORDER_MARK_EVENTS = { voided: "order.voided", restored: "order.restored" } as const;
/** Written as the partial index `shop_events_order_marks` has it, so that the index serves it. */
const ORDER_MARKS_CONDITION = "name IN ('order.voided', 'order.restored')";

export function insertEvent(shop: string, event: DeviceEvent): SqlStatement {
  return {
    sql: `INSERT INTO shop_events (shop_id, ${eventColumns})
          VALUES (${shop}, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    params: eventParams(event),
  };
}

/**
 * A change event is inserted only when the stored value differs. The guard is
 * evaluated in SQL inside the same batch as the state upsert that follows, so a
 * repeated observation adds neither a row nor a state write, without a read
 * round trip first.
 */
function insertChangeIfDifferent(
  shop: string,
  event: DeviceEvent,
  write: { deviceId: string; capability: string; key: string; value: string },
): SqlStatement {
  return {
    sql: `INSERT INTO shop_events (shop_id, ${eventColumns})
          SELECT ${shop}, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          WHERE NOT EXISTS (SELECT 1 FROM device_state WHERE shop_id = ${shop}
            AND device_id = ? AND capability = ? AND key = ? AND value_json = ?)`,
    params: [...eventParams(event), write.deviceId, write.capability, write.key, write.value],
  };
}

export function createDeviceEventRepository(executor: SqlExecutor): DeviceEventRepository {
  const shop = sqlShop(executor);
  return {
    async record(input: DeviceRecord) {
      const statements: SqlStatement[] = input.events.map((event) => insertEvent(shop, event));
      // Changes are written only when their state moved, which SQL decides.
      const guarded: DeviceEvent[] = [];

      if (input.operation) {
        const op = input.operation;
        statements.push({
          sql: `INSERT INTO device_operations (shop_id, ${operationColumns})
                VALUES (${shop}, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          params: [
            op.id,
            op.deviceId,
            op.capability,
            op.action,
            op.parentId,
            op.playerId,
            op.staffId,
            op.status,
            op.countsAsPlay ? 1 : 0,
            op.failure,
            JSON.stringify(op.payload),
            op.requestedAt.toISOString(),
            op.settledAt?.toISOString() ?? null,
          ],
        });
      }

      if (input.settle) {
        // Only a pending operation is settled: a late or duplicate result must
        // not overturn an outcome that has already been recorded.
        statements.push({
          sql: `UPDATE device_operations SET status = ?, failure = ?, settled_at = ?
                WHERE shop_id = ${shop} AND id = ? AND status = 'pending'`,
          params: [
            input.settle.status,
            input.settle.failure,
            input.settle.settledAt.toISOString(),
            input.settle.operationId,
          ],
        });
      }

      for (const { write, event } of input.states ?? []) {
        const value = JSON.stringify(write.value ?? null);
        const target = { ...write, value };
        // Order matters: the change guard must read the old value before the
        // upsert below replaces it.
        if (event) {
          statements.push(insertChangeIfDifferent(shop, event, target));
          guarded.push(event);
        }
        statements.push({
          sql: `INSERT INTO device_state (shop_id, device_id, capability, key, value_json, authority, event_id, changed_at)
                VALUES (${shop}, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(shop_id, device_id, capability, key) DO UPDATE SET
                  value_json = excluded.value_json,
                  authority = excluded.authority,
                  event_id = excluded.event_id,
                  changed_at = excluded.changed_at
                WHERE device_state.value_json != excluded.value_json`,
          params: [
            write.deviceId,
            write.capability,
            write.key,
            value,
            write.authority,
            event?.id ?? null,
            (event?.occurredAt ?? write.at ?? new Date()).toISOString(),
          ],
        });
      }

      if (statements.length) await executor.batch(statements);
      if (!guarded.length) return [...input.events];
      const written = new Set((await executor.all<{ id: string }>(
        `SELECT id FROM shop_events WHERE shop_id = ${shop} AND id IN (SELECT value FROM json_each(?))`,
        [JSON.stringify(guarded.map((event) => event.id))],
      )).map((row) => row.id));
      return [...input.events, ...guarded.filter((event) => written.has(event.id))];
    },

    async listEvents({ deviceId, limit, before }) {
      // A resource's history is every event it appears in: what happened to it,
      // and what came through it. Each half reads its own index; an event that
      // is both (a command said to a bot) is listed once.
      // The cursor must be an event of this same history; any other lists nothing.
      const older = before
        ? `AND (occurred_at, id) < (SELECT occurred_at, id FROM shop_events
             WHERE shop_id = ${shop} AND id = ? AND (device_id = ? OR via_resource_id = ?))`
        : "";
      const half = (column: string) =>
        `SELECT * FROM (SELECT ${eventColumns} FROM shop_events
           WHERE shop_id = ${shop} AND ${column} = ? ${older}
           ORDER BY occurred_at DESC, id DESC LIMIT ?)`;
      const params = [deviceId, ...(before ? [before, deviceId, deviceId] : []), limit];
      const rows = await executor.all<EventRow>(
        `${half("device_id")} UNION ${half("via_resource_id")} ORDER BY occurred_at DESC, id DESC LIMIT ?`,
        [...params, ...params, limit],
      );
      return rows.map(toEvent);
    },

    async listShopEvents(input: ListShopEventsInput) {
      const scope = input.scope ?? "all";
      const conditions: string[] = [`shop_id = ${shop}`];
      const params: SqlValue[] = [];
      if (scope === "non_resource") {
        conditions.push("device_id IS NULL");
      } else if (scope === "resource") {
        conditions.push("device_id IS NOT NULL");
      }
      if (input.deviceId) {
        conditions.push("(device_id = ? OR via_resource_id = ?)");
        params.push(input.deviceId, input.deviceId);
      }
      if (input.capability) {
        conditions.push("capability = ?");
        params.push(input.capability);
      }
      if (input.excludeCapabilities?.length) {
        conditions.push(`capability NOT IN (${input.excludeCapabilities.map(() => "?").join(", ")})`);
        params.push(...input.excludeCapabilities);
      }
      if (input.marksOf) {
        conditions.push(`${ORDER_MARKS_CONDITION} AND json_extract(payload_json, '$.orderEventId') IN (SELECT value FROM json_each(?))`);
        params.push(JSON.stringify(input.marksOf));
      }
      if (input.orderStatus) {
        // How an order stands is what the latest mark on it says; one never marked is valid.
        conditions.push(`COALESCE((SELECT mark.name FROM shop_events mark WHERE mark.shop_id = shop_events.shop_id
          AND ${ORDER_MARKS_CONDITION.replaceAll("name", "mark.name")} AND json_extract(mark.payload_json, '$.orderEventId') = shop_events.id
          ORDER BY mark.occurred_at DESC, mark.rowid DESC LIMIT 1), '') ${input.orderStatus === "voided" ? "=" : "!="} '${ORDER_MARK_EVENTS.voided}'`);
      }
      if (input.excludeNames?.length) {
        conditions.push(`name NOT IN (${input.excludeNames.map(() => "?").join(", ")})`);
        params.push(...input.excludeNames);
      }
      if (input.onlyEffects) {
        conditions.push("effects_json IS NOT NULL");
      }
      if (input.names?.length) {
        const isAllOrders = input.names.length === ORDER_EVENT_NAMES.length &&
          ORDER_EVENT_NAMES.every((name) => input.names!.includes(name));
        if (isAllOrders) {
          conditions.push(ORDER_EVENTS_CONDITION);
        } else {
          conditions.push(`name IN (${input.names.map(() => "?").join(", ")})`);
          params.push(...input.names);
        }
      }
      if (input.playerId) {
        conditions.push("(player_id = ? OR json_extract(payload_json, '$.forPlayerId') = ?)");
        params.push(input.playerId, input.playerId);
      }
      if (input.from) {
        conditions.push("occurred_at >= ?");
        params.push(input.from.toISOString());
      }
      if (input.to) {
        conditions.push("occurred_at <= ?");
        params.push(input.to.toISOString());
      }
      const baseWhere = conditions.join(" AND ");
      const cursorClause = input.before
        ? `AND (occurred_at, id) < (SELECT occurred_at, id FROM shop_events WHERE ${baseWhere} AND id = ?)`
        : "";
      const rows = await executor.all<EventRow>(
        `SELECT ${eventColumns} FROM shop_events
         WHERE ${baseWhere} ${cursorClause}
         ORDER BY occurred_at DESC, id DESC LIMIT ?`,
        [...params, ...(input.before ? [...params, input.before] : []), input.limit],
      );
      return rows.map(toEvent);
    },

    async getOperation(id) {
      const row = await executor.first<OperationRow>(
        `SELECT ${operationColumns} FROM device_operations WHERE shop_id = ${shop} AND id = ?`,
        [id],
      );
      return row ? toOperation(row) : null;
    },

    async listOperationsByPlayer(playerId) {
      const rows = await executor.all<OperationRow>(
        `SELECT ${operationColumns} FROM device_operations
         WHERE shop_id = ${shop} AND player_id = ? ORDER BY requested_at`,
        [playerId],
      );
      return rows.map(toOperation);
    },

    async listRecentOperations(limit) {
      const rows = await executor.all<OperationRow>(
        `SELECT ${operationColumns} FROM device_operations
         WHERE shop_id = ${shop} ORDER BY requested_at DESC, id LIMIT ?`,
        [limit],
      );
      return rows.map(toOperation);
    },

    async listState(deviceIds) {
      if (deviceIds && !deviceIds.length) return [];
      const rows = deviceIds
        ? await executor.all<StateRow>(
            `SELECT device_id, capability, key, value_json, authority, event_id, changed_at
             FROM device_state WHERE shop_id = ${shop}
               AND device_id IN (SELECT value FROM json_each(?))`,
            [JSON.stringify(deviceIds)],
          )
        : await executor.all<StateRow>(
            `SELECT device_id, capability, key, value_json, authority, event_id, changed_at
             FROM device_state WHERE shop_id = ${shop}`,
          );
      return rows.map(toState);
    },
  };
}

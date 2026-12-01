import type { DeviceEvent, EventEffect, ShopEvent } from "@prism/core";
import { refusedWrite, writeEffect, type Written } from "./declared-writes";
import { insertEvent } from "./device-event-repository";
import { sqlShop } from "./shop-scope";
import type { CreateSqlRepositoriesInput, SqlStatement } from "./repositories";

/** An event and what it changes. */
export type ShopEventCommit = { event: ShopEvent; effects: readonly EventEffect[] };

/** A `ShopEventStore` that can also commit what happened to several players at once. */
export type SqlShopEventStore = {
  commit(event: ShopEvent, effects: readonly EventEffect[]): Promise<DeviceEvent>;
  /** All of the events with all of their effects, or none. */
  commitAll(commits: readonly ShopEventCommit[]): Promise<DeviceEvent[]>;
};

export function createShopEventStore(input: CreateSqlRepositoriesInput): SqlShopEventStore {
  async function commitAll(commits: readonly ShopEventCommit[]): Promise<DeviceEvent[]> {
    const rows: DeviceEvent[] = [];
    const statements: SqlStatement[] = [];
    for (const { event, effects } of commits) {
      const written: Written[] = [];
      for (const effect of effects) written.push(await writeEffect(effect, event, input));
      const records = written.flatMap((effect) => effect.records);
      const row: DeviceEvent = {
        id: event.id,
        deviceId: event.resourceId ?? null,
        capability: event.capability ?? "shop",
        kind: "signal",
        name: event.name,
        operationId: event.operationId ?? null,
        parentOperationId: event.parentOperationId ?? null,
        origin: event.origin ?? "platform",
        playerId: event.playerId,
        staffId: event.staffId ?? null,
        payload: event.payload,
        occurredAt: event.occurredAt,
        via: event.via ?? null,
        ...(records.length ? { effects: records } : {}),
      };
      rows.push(row);
      // The event goes in before its effects: a second commit of the same happening fails on it.
      statements.push(insertEvent(sqlShop(input.executor), row), ...written.flatMap((effect) => effect.statements));
    }
    if (!statements.length) return rows;
    try {
      await input.executor.batch(statements);
    } catch (error) {
      throw refusedWrite(commits.flatMap(({ effects }) => effects), error);
    }
    return rows;
  }
  return {
    commitAll,
    async commit(event, effects) {
      return (await commitAll([{ event, effects }]))[0]!;
    },
  };
}

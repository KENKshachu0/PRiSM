/**
 * Carries out effects as their declarations in `@prism/core` say: one row the platform writes itself, a row of the shop's
 * setup, or SQL of the effect's own, asked for by name and provided under `effect-writes/`. Nothing here knows an effect
 * by name; what is particular to one is said in its declaration, or with its SQL.
 */
import {
  configRecords, declarationOf, declaredRecords, PrismDomainError,
  type ConfigIdentity, type CustomWrite as CustomDeclared, type EventEffect, type EventEffectRecord, type EventValue,
  type LooseShape, type RowWrite, type ShopEvent,
} from "@prism/core";
import { configStatements, configTables } from "./config-writes";
import {
  configRefusals, configRows, customWrites, type ConfigRows, type ConfigRowsName, type CustomWrite, type CustomWriteName,
  type Refusal, type WriteContext,
} from "./effect-writes";
import { sqlShop } from "./shop-scope";
import type { CreateSqlRepositoriesInput, SqlStatement, SqlValue } from "./repositories";

export type Written = { records: EventEffectRecord[]; statements: SqlStatement[] };

function columnValue(value: unknown, json?: boolean): SqlValue {
  if (value === undefined || value === null) return null;
  if (value instanceof Date) return value.toISOString();
  if (json || typeof value === "object") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? 1 : 0;
  return value as SqlValue;
}

const fromEvent: Record<EventValue, (context: WriteContext) => SqlValue> = {
  player: (context) => context.playerId(),
  occurredAt: ({ event }) => event.occurredAt.toISOString(),
  eventId: ({ event }) => event.id,
  newId: ({ input }) => input.id(),
};

type Column = { column: string; value: SqlValue; key: boolean };

/** The one row a declared write adds, changes or removes; `null` for an update that carries nothing to change. */
function rowStatement(effect: EventEffect, write: RowWrite, fields: LooseShape, context: WriteContext): SqlStatement | null {
  const part = (source: unknown) => (write.of ? (source as Record<string, unknown>)[write.of] : source) as Record<string, unknown>;
  const rules = write.of ? fields[write.of]!.fields! : fields;
  const source = part(effect);
  const own: Column[] = Object.entries(rules)
    // An update leaves alone what the effect does not carry.
    .filter(([name, rule]) => rule.column && !(write.row === "update" && source[name] === undefined))
    .map(([name, rule]) => ({ column: rule.column!, value: columnValue(source[name], rule.json), key: !!rule.key }));
  const given: Column[] = Object.entries(write.event ?? {})
    .map(([column, value]) => ({ column, value: fromEvent[value](context), key: !!write.eventKeys?.includes(column) }));
  const columns = [...own, ...given];
  const keys = columns.filter((column) => column.key);
  const rest = columns.filter((column) => !column.key);
  const { shop } = context;
  const where = [`shop_id = ${shop}`, ...keys.map(({ column }) => `${column} = ?`)].join(" AND ");
  const keyValues = keys.map(({ value }) => value);

  if (write.row === "delete") return { sql: `DELETE FROM ${write.table} WHERE ${where}`, params: keyValues };
  if (write.row === "update") {
    return rest.length
      ? { sql: `UPDATE ${write.table} SET ${rest.map(({ column }) => `${column} = ?`).join(", ")} WHERE ${where}`,
          params: [...rest.map(({ value }) => value), ...keyValues] }
      : null;
  }
  const insert = `INSERT INTO ${write.table} (shop_id, ${columns.map(({ column }) => column).join(", ")}) VALUES (${shop}, ${columns.map(() => "?").join(", ")})`;
  return {
    sql: write.row === "upsert"
      ? `${insert} ON CONFLICT(shop_id, ${keys.map(({ column }) => column).join(", ")}) DO UPDATE SET ${rest.map(({ column }) => `${column} = excluded.${column}`).join(", ")}`
      : insert,
    params: columns.map(({ value }) => value),
  };
}

const WRITES_TABLE = /^\s*(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|UPDATE|DELETE\s+FROM)\s+(\w+)/i;

/** SQL of an effect's own keeps to the tables its declaration lists. */
function declaredTablesOnly(declared: CustomDeclared, statements: SqlStatement[]): SqlStatement[] {
  for (const { sql } of statements) {
    const table = WRITES_TABLE.exec(sql)?.[1];
    if (!table || !declared.tables.includes(table))
      throw new Error(`The ${declared.custom} write touches ${table ?? "an unreadable statement"}, which it does not declare.`);
  }
  return statements;
}

export async function writeEffect(effect: EventEffect, event: ShopEvent, input: CreateSqlRepositoriesInput): Promise<Written> {
  const { write, fields, identify } = declarationOf(effect);
  const context: WriteContext = {
    shop: sqlShop(input.executor),
    event,
    input,
    playerId: () => {
      if (!event.playerId) throw new Error(`Event ${event.name} changes a player but names none.`);
      return event.playerId;
    },
  };
  if ("rows" in write) {
    const identity: ConfigIdentity = identify!(effect);
    const { before, after } = (configRows[write.rows as ConfigRowsName] as ConfigRows<ConfigRowsName>)(effect as never);
    const records = configRecords(identity, before, after);
    // A row left as it was is not written, and the event says nothing of it.
    return records.length
      ? { records, statements: configStatements(context.shop, { ...identity, before, after }, event.occurredAt) }
      : { records, statements: [] };
  }
  if ("custom" in write) {
    const custom = customWrites[write.custom as CustomWriteName] as CustomWrite<CustomWriteName>;
    return { records: declaredRecords(effect), statements: declaredTablesOnly(write, await custom.statements(effect as never, context)) };
  }
  const statement = rowStatement(effect, write, fields!, context);
  return statement ? { records: declaredRecords(effect), statements: [statement] } : { records: [], statements: [] };
}

function refusalsOf(effect: EventEffect): readonly Refusal[] {
  const { write, identify } = declarationOf(effect);
  if ("custom" in write) return customWrites[write.custom as CustomWriteName].refusals ?? [];
  return "rows" in write ? configTables[identify!(effect).entity].refusals ?? [] : [];
}

/**
 * What a refused write means, by what the effects in it say of themselves; the error as it is when none of them knows.
 * What an effect says of its own SQL goes before what any config edit would say.
 */
export function refusedWrite(effects: readonly EventEffect[], error: unknown): unknown {
  const message = String((error as Error)?.message ?? error);
  const refusals = [
    ...effects.flatMap(refusalsOf),
    ...(effects.some((effect) => "rows" in declarationOf(effect).write) ? configRefusals : []),
  ];
  const refusal = refusals.find((each) => message.includes(each.when));
  return refusal ? new PrismDomainError(refusal.message, refusal.code) : error;
}

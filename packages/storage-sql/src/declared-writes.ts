/**
 * Writes the effects declared in `@prism/core`. A declared effect says how it is written: one inserted row, built here from
 * its fields' columns, or SQL of its own, which it names and `customWrites` below provides. Nothing here asks which kind
 * an effect is; what is particular to one, such as what a refused write means, is said with its SQL.
 */
import {
  declaredRecords, effectDeclarations, isDeclaredEffect, PrismDomainError,
  type DeclaredEffect, type DeclaredEffectRecord, type DeclaredKind, type EffectDeclarations, type EventEffect, type ShopEvent,
} from "@prism/core";
import { sqlShop } from "./shop-scope";
import type { CreateSqlRepositoriesInput, SqlStatement, SqlValue } from "./repositories";

/** The names the declarations ask for SQL under. */
type CustomWriteName = {
  [Kind in DeclaredKind]: EffectDeclarations[Kind]["write"] extends { custom: infer Name extends string } ? Name : never;
}[DeclaredKind];

/** The effects asking for the SQL of one name. */
type WrittenBy<Name extends CustomWriteName> = Extract<EventEffect, {
  kind: { [Kind in DeclaredKind]: EffectDeclarations[Kind]["write"] extends { custom: Name } ? Kind : never }[DeclaredKind];
}>;

/** A way the database refuses a write, told by what it says, and what that means to whoever asked. */
type Refusal = { when: string; code: string; message: string };

type CustomWrite<Name extends CustomWriteName> = {
  /** What it writes. The record the event keeps is not its to say: that comes from the declaration. */
  statements(effect: WrittenBy<Name>, context: { shop: string; event: ShopEvent; input: CreateSqlRepositoriesInput }): SqlStatement[];
  refusals?: readonly Refusal[];
};

// A name a declaration asks for and nobody provides, or one provided that none asks for, does not compile.
const customWrites: { [Name in CustomWriteName]: CustomWrite<Name> } = {
  stock: {
    statements: ({ resourceId, changes }, { shop }) => changes.map((change): SqlStatement => {
      const where = `shop_id = ${shop} AND resource_id = ? AND product_id = ?`;
      const key = [resourceId, change.productId];
      // Taking more than is left breaks the table's constraint, and with it the whole commit.
      if ("delta" in change) return { sql: `UPDATE resource_shop_stock SET quantity = quantity + ? WHERE ${where}`, params: [change.delta, ...key] };
      if (change.quantity === null) return { sql: `DELETE FROM resource_shop_stock WHERE ${where}`, params: key };
      return {
        sql: `INSERT INTO resource_shop_stock(shop_id, resource_id, product_id, quantity) VALUES (${shop}, ?, ?, ?)
              ON CONFLICT(shop_id, resource_id, product_id) DO UPDATE SET quantity = excluded.quantity`,
        params: [...key, change.quantity],
      };
    }),
    refusals: [{ when: "resource_shop_stock_not_negative", code: "SHOP_OUT_OF_STOCK", message: "库存不足，请重新选购" }],
  },
};

type LooseDeclaration = {
  of?: string;
  fields: Readonly<Record<string, { column?: string }>>;
  write: { insert: string; newId?: string } | { custom: CustomWriteName };
};
const declarationOf = (effect: EventEffect) => effectDeclarations[effect.kind as DeclaredKind] as unknown as LooseDeclaration;

function columnValue(value: unknown): SqlValue {
  if (value === undefined || value === null) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "boolean") return value ? 1 : 0;
  return typeof value === "object" ? JSON.stringify(value) : value as SqlValue;
}

/** The one row a declared insert adds, each field in its column. */
function insertion(effect: DeclaredEffect, declaration: LooseDeclaration, write: { insert: string; newId?: string }, shop: string, input: CreateSqlRepositoriesInput): SqlStatement {
  const source = (declaration.of ? (effect as unknown as Record<string, unknown>)[declaration.of] : effect) as Record<string, unknown>;
  const row: [string, SqlValue][] = [
    ...(write.newId ? [[write.newId, input.id()] as [string, SqlValue]] : []),
    ...Object.entries(declaration.fields).map(([field, rule]): [string, SqlValue] => [rule.column!, columnValue(source[field])]),
  ];
  return {
    sql: `INSERT INTO ${write.insert} (shop_id, ${row.map(([column]) => column).join(", ")}) VALUES (${shop}, ${row.map(() => "?").join(", ")})`,
    params: row.map(([, value]) => value),
  };
}

export function writeDeclared(effect: DeclaredEffect, event: ShopEvent, input: CreateSqlRepositoriesInput): { records: DeclaredEffectRecord[]; statements: SqlStatement[] } {
  const declaration = declarationOf(effect);
  const shop = sqlShop(input.executor);
  const { write } = declaration;
  return {
    records: declaredRecords(effect),
    statements: "insert" in write
      ? [insertion(effect, declaration, write, shop, input)]
      : (customWrites[write.custom] as CustomWrite<CustomWriteName>).statements(effect as WrittenBy<CustomWriteName>, { shop, event, input }),
  };
}

/** What a refused write means, by what the effects in it say of themselves; `null` when none of them knows. */
export function declaredRefusal(effects: readonly EventEffect[], error: unknown): PrismDomainError | null {
  const message = String((error as Error)?.message ?? error);
  for (const effect of effects) {
    if (!isDeclaredEffect(effect)) continue;
    const { write } = declarationOf(effect);
    if (!("custom" in write)) continue;
    const refusal = customWrites[write.custom].refusals?.find((each) => message.includes(each.when));
    if (refusal) return new PrismDomainError(refusal.message, refusal.code);
  }
  return null;
}

/**
 * Editing a shop's setup: each row edited is a `config` effect, and what one person saved at once is one event with all of
 * them. A row left as it was is no effect, and saving nothing new is no event.
 */
import type { D1DatabaseLike } from "@prism/adapter-d1";
import { appSettingName, configChanges, type ConfigEntity, type ConfigRow, type EventEffect } from "@prism/core";
import { configTables } from "@prism/storage-sql";
import type { Env } from "../bindings.js";
import { writableStaffOfAccount } from "../middleware/auth.js";
import { shopRepositories } from "./shop-repositories.js";

export type ConfigEffect = Extract<EventEffect, { kind: "config" }>;
export type ConfigKey = Readonly<Record<string, string>>;

/** A row as stored, without its shop and its key; `null` when there is none. */
export async function readConfigRow(db: D1DatabaseLike, shopId: string, entity: ConfigEntity, key: ConfigKey): Promise<ConfigRow | null> {
  const spec = configTables[entity];
  const shopColumn = spec.shopColumn ?? "shop_id";
  const row = await db.prepare(`SELECT * FROM ${spec.table} WHERE ${[`${shopColumn} = ?`, ...spec.keys.map((column) => `${column} = ?`)].join(" AND ")}`)
    .bind(shopId, ...spec.keys.map((column) => key[column]!))
    .first<Record<string, string | number | null>>();
  if (!row) return null;
  const columns = { ...row };
  for (const column of [shopColumn, ...spec.keys]) delete columns[column];
  return columns;
}

/** The effect taking a row from `before` to `after`, or `null` when nothing an event tells of would differ. */
export function configEffect(entity: ConfigEntity, key: ConfigKey, name: string, before: ConfigRow | null, after: ConfigRow | null): ConfigEffect | null {
  if (before === null && after === null) return null;
  if (before && after && !configChanges(entity, before, after, key).length) return null;
  return { kind: "config", entity, key, name, before, after };
}

/** The effect making a stored row `after`: adding it, or editing the columns `after` names. */
export async function configUpsert(
  db: D1DatabaseLike, shopId: string, entity: ConfigEntity, key: ConfigKey, name: string,
  after: ConfigRow, created: ConfigRow = {},
): Promise<ConfigEffect | null> {
  const before = await readConfigRow(db, shopId, entity, key);
  return configEffect(entity, key, name, before, before ? after : { ...created, ...after });
}

/**
 * The effect writing one of the settings the shop keeps under a key, or `null` when it already reads that way. `unset` is
 * what the shop reads while no row is kept: saving that, or nothing but blanks, changes nothing.
 */
export async function settingEffect(db: D1DatabaseLike, shopId: string, key: string, value: unknown, unset?: unknown): Promise<ConfigEffect | null> {
  const before = await readConfigRow(db, shopId, "shop_setting", { key });
  const after = { value_json: JSON.stringify(value) };
  const read = unset === undefined ? null : { value_json: JSON.stringify(unset) };
  if (!before && !configChanges("shop_setting", read, after, { key }).length) return null;
  return configEffect("shop_setting", { key }, appSettingName(key), before, after);
}

/** The effect removing a stored row, or `null` when there is none. */
export async function configRemoval(db: D1DatabaseLike, shopId: string, entity: ConfigEntity, key: ConfigKey, name: string): Promise<ConfigEffect | null> {
  return configEffect(entity, key, name, await readConfigRow(db, shopId, entity, key), null);
}

export type ConfigEditor = { id: string; displayName: string };

/**
 * Writes what one person saved as one event. Answers whether anything differed: when nothing did, nothing is written and
 * nothing happened.
 */
export async function commitConfig(input: {
  db: D1DatabaseLike;
  env: Env;
  shopId: string;
  /** Who saved it: the shop's staff member, or else their platform account. */
  editor: ConfigEditor | { staffId: string };
  event: string;
  /** What the log calls the thing edited. */
  name: string;
  /** The resource edited, so that it shows in that resource's history. Not for one being removed. */
  resourceId?: string;
  effects: ReadonlyArray<EventEffect | null>;
  /** For an edit that may happen only once, such as one asked for again after its answer was lost. */
  id?: string;
  /** What the event keeps besides what it is called. */
  payload?: Record<string, unknown>;
}): Promise<boolean> {
  const effects = input.effects.filter((effect): effect is EventEffect => !!effect);
  if (!effects.length) return false;
  const { editor } = input;
  // A platform administrator who works at no shop is still told apart by their account.
  const staffId = "staffId" in editor ? editor.staffId
    : await writableStaffOfAccount(input.db, input.shopId, editor) ?? `user:${editor.id}`;
  await shopRepositories({ db: input.db, env: input.env, shopId: input.shopId }).events.commit({
    id: input.id ?? crypto.randomUUID(),
    name: input.event,
    // Not a device's own capability: nobody is seen at a resource by editing it.
    capability: "config",
    playerId: null,
    staffId,
    ...(input.resourceId ? { resourceId: input.resourceId } : {}),
    payload: { ...input.payload, name: input.name, ...("displayName" in editor ? { operatorName: editor.displayName } : {}) },
    occurredAt: new Date(),
  }, effects);
  return true;
}

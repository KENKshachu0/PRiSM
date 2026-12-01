/**
 * How one effect says everything about itself: what it is given and what the log keeps of each part, how it is written,
 * what its records point at, and what they say. Whatever commits, records or shows effects reads this, and knows none
 * of them by name.
 *
 * The record an event keeps is made in two steps. The rules in `fields` filter what the effect was given; `record` may then
 * reshape what is left, and sees nothing else: what is left out is not there for it, and what is masked is only `***`.
 */
import type { ConfigEntity } from "../config-changes";
import type { EventEffect } from "../shop-event-effects";
import type { Kept, Keys, Rule, Shape } from "./shape";

export type EffectKind = EventEffect["kind"];
export type EffectOf<Kind extends EffectKind> = Extract<EventEffect, { kind: Kind }>;
type Given<Kind extends EffectKind> = EffectOf<Kind> extends infer Effect ? (Effect extends unknown ? Omit<Effect, "kind"> : never) : never;

/** What a declared write takes from the event, not from the effect. `newId` is a new id for the row. */
export type EventValue = "player" | "occurredAt" | "eventId" | "newId";

/**
 * One row written by the platform: each field of the effect, or of its part `of`, says its column (`null` for one that is
 * not stored), and `key` marks the columns that pick the row. `event` fills columns from the event.
 */
export type RowWrite = {
  readonly table: string;
  /** `update` sets only what the effect carries; carrying nothing, it writes nothing and the event says nothing of it. */
  readonly row: "insert" | "update" | "upsert" | "delete";
  readonly of?: string;
  readonly event?: Readonly<Record<string, EventValue>>;
  /** The columns from the event that pick the row. */
  readonly eventKeys?: readonly string[];
};

/** SQL of the effect's own, which the storage adapter provides under this name, and the tables it writes. */
export type CustomWrite = { readonly custom: string; readonly tables: readonly string[] };

type Columned = Readonly<Record<string, { readonly column: string | null; readonly key?: true }>>;

/** A declared row write needs a column said for every field it writes from. */
type ColumnsSaid<Fields, Write> =
  Write extends { row: string }
    ? Write extends { of: infer Part extends keyof Fields }
      ? Fields[Part] extends { fields: Columned } ? unknown : { everyFieldSaysItsColumn: Part }
      : Fields extends Columned ? unknown : { everyFieldSaysItsColumn: keyof Fields }
    : unknown;

/** The rules for what an effect is given, allowing where each is stored. */
type Rules<Kind extends EffectKind> = { readonly [Field in Keys<Given<Kind>>]: Stored<Shape<Given<Kind>>[Field]> };
type Stored<R> = R extends { readonly fields: infer Inner }
  ? Omit<R, "fields"> & { readonly fields: { readonly [Key in keyof Inner]: Stored<Inner[Key]> } } & Placed
  : R & Placed;
type Placed = { readonly column?: string | null; readonly key?: true; readonly json?: true };

type NoOthers<Fields, Allowed> = { readonly [Extra in Exclude<keyof Fields, Allowed>]: never };

export type Ref = "asset" | "present" | "plan" | "resource";

export type Saying<Body> = {
  /** What this sort of change is called. */
  label: string;
  /** Which of the record's ids to look up names for. */
  refs?: { readonly [Field in Keys<Body>]?: Ref };
  /** A template with `{param}` places, and what goes in them. */
  describe(record: Body, names: EffectLabelContext): { template: string; params: Record<string, string> };
};

/** Names the server looks up for the ids records point at. */
export type EffectLabelContext = {
  assetName?: (assetType: string, assetCode: string) => string | undefined;
  presentName?: (presentId: string) => string | undefined;
  planName?: (planId: string) => string | undefined;
  resourceName?: (resourceId: string) => string | undefined;
};

/**
 * An effect that leaves records of its own. `record` makes them from what `fields` keep: one, several, or none.
 * Use `kept` when what is kept is already the record.
 */
export const effect = <Kind extends EffectKind>() => <
  const Fields extends Rules<Kind>,
  Body extends object,
  const Write extends RowWrite | CustomWrite,
>(declaration: {
  readonly fields: Fields & NoOthers<Fields, Keys<Given<Kind>>>;
  readonly record: (kept: Kept<Given<Kind>, Fields>) => Body | readonly Body[];
  readonly write: Write & ColumnsSaid<Fields, Write>;
}) => ({
  saying: (saying: Saying<Body>) => ({ ...declaration, write: declaration.write as Write, ...saying }),
});

export const kept = <T>(value: T): T => value;

/** Which row of the shop's setup an effect changes, and what the log calls it. */
export type ConfigIdentity = { entity: ConfigEntity; key: Readonly<Record<string, string>>; name: string };

/**
 * An effect that edits a row of the shop's setup. What the log keeps of it goes by the rules for that row's columns
 * (`config-changes.ts`), so it is recorded as a `config` change. The storage adapter provides the row before and after
 * under `rows`.
 */
export const configEdit = <Kind extends EffectKind>() => <const Rows extends string>(declaration: {
  readonly rows: Rows;
  readonly identify: (effect: EffectOf<Kind>) => ConfigIdentity;
}) => ({ write: { rows: declaration.rows }, identify: declaration.identify });

export type { Rule };

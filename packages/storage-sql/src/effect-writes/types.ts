import type { ConfigRow, EffectDeclarations, EffectKind, EventEffect, ShopEvent } from "@prism/core";
import type { CreateSqlRepositoriesInput, SqlStatement } from "../repositories";

type WriteOf<Kind extends EffectKind> = EffectDeclarations[Kind]["write"];

/** The names declarations ask for SQL under. */
export type CustomWriteName = { [Kind in EffectKind]: WriteOf<Kind> extends { custom: infer Name extends string } ? Name : never }[EffectKind];
/** The names declarations of config edits ask for their rows under. */
export type ConfigRowsName = { [Kind in EffectKind]: WriteOf<Kind> extends { rows: infer Name extends string } ? Name : never }[EffectKind];

type AskingCustom<Name> = { [Kind in EffectKind]: WriteOf<Kind> extends { custom: Name } ? Kind : never }[EffectKind];
type AskingRows<Name> = { [Kind in EffectKind]: WriteOf<Kind> extends { rows: Name } ? Kind : never }[EffectKind];

/** A way the database refuses a write, told by what it says, and what that means to whoever asked. */
export type Refusal = { when: string; code: string; message: string };

export type WriteContext = {
  /** The shop, quoted for the statement. */
  shop: string;
  event: ShopEvent;
  input: CreateSqlRepositoriesInput;
  /** The player the event is about; an effect on a player cannot go with an event about nobody. */
  playerId(): string;
};

export type CustomWrite<Name extends CustomWriteName> = {
  /** What it writes. The record the event keeps is not its to say: that comes from the declaration. */
  statements(effect: Extract<EventEffect, { kind: AskingCustom<Name> }>, context: WriteContext): SqlStatement[] | Promise<SqlStatement[]>;
  refusals?: readonly Refusal[];
};

export type CustomWrites<Names extends CustomWriteName> = { [Name in Names]: CustomWrite<Name> };

/** The row of the shop's setup a config edit changes, before and after, as its table stores it. */
export type ConfigRows<Name extends ConfigRowsName> =
  (effect: Extract<EventEffect, { kind: AskingRows<Name> }>) => { before: ConfigRow | null; after: ConfigRow | null };

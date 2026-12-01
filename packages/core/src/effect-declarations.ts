/**
 * What an effect is given, said once: for each field, whether the log keeps it and what it points at, and how the effect is
 * written. The record the event keeps is made from this and nothing else.
 *
 * `write` is one of two things. `insert` is one row the platform writes itself, each field in its column. `custom` names
 * SQL of the effect's own; the storage adapter has to provide it under that name, or it does not compile.
 *
 * Effects not declared here yet are still written by hand in the storage adapter.
 */
import type { EventEffect } from "./shop-event-effects";

/** How the log keeps a value: as it is, only as `***`, or not at all. */
export type FieldLog = "show" | "mask" | "omit";

/** What the log looks up to say a name for an id. */
export type FieldRef = "present" | "resource";

export const MASKED = "***";

type Logged = { readonly log: FieldLog; readonly ref?: FieldRef };

/** Every key of every member of a union. */
type Keys<T> = T extends unknown ? keyof T : never;

type Input<Kind extends EventEffect["kind"]> = Extract<EventEffect, { kind: Kind }>;

/** An effect that adds one row, taken from the part of the effect named `of`. */
type Inserted<Kind extends EventEffect["kind"], Part extends keyof Input<Kind>> = {
  readonly of: Part;
  readonly fields: { readonly [Field in keyof Input<Kind>[Part]]: Logged & { readonly column: string } };
  readonly write: {
    readonly insert: string;
    /** The column of the row's own new id. */
    readonly newId?: string;
  };
};

/** An effect with SQL of its own. With `each`, it leaves one record per item of that list. */
type CustomWritten<Kind extends EventEffect["kind"], List extends keyof Input<Kind>> = {
  readonly fields: { readonly [Field in Exclude<keyof Input<Kind>, "kind" | List>]: Logged };
  readonly each: {
    readonly list: List;
    readonly fields: { readonly [Field in Keys<Input<Kind>[List] extends readonly (infer Item)[] ? Item : never>]: Logged };
  };
  readonly write: {
    readonly custom: string;
    /** The tables its SQL writes. */
    readonly tables: readonly string[];
  };
};

const claim = {
  of: "claim",
  fields: {
    playerId: { log: "omit", column: "player_id" },
    presentId: { log: "show", column: "present_id", ref: "present" },
    codeId: { log: "show", column: "code_id" },
    claimedAt: { log: "omit", column: "claimed_at" },
  },
  write: { insert: "present_claims", newId: "id" },
} as const satisfies Inserted<"claim", "claim">;

const stock = {
  fields: { resourceId: { log: "show", ref: "resource" } },
  each: {
    list: "changes",
    fields: {
      productId: { log: "show" },
      productName: { log: "show" },
      delta: { log: "show" },
      quantity: { log: "show" },
    },
  },
  write: { custom: "stock", tables: ["resource_shop_stock"] },
} as const satisfies CustomWritten<"stock", "changes">;

export const effectDeclarations = { claim, stock } as const;

export type EffectDeclarations = typeof effectDeclarations;
export type DeclaredKind = keyof EffectDeclarations;
export type DeclaredEffect = Input<DeclaredKind>;

export const isDeclaredEffect = (effect: EventEffect): effect is DeclaredEffect => effect.kind in effectDeclarations;

/** What a structure keeps in the log under these rules. */
type Kept<T, Fields> = T extends unknown
  ? {
      [Name in keyof T & keyof Fields as Fields[Name] extends { log: "omit" } ? never : Name]:
        Fields[Name] extends { log: "mask" } ? typeof MASKED : T[Name];
    }
  : never;

type RecordOf<Kind extends DeclaredKind> = { kind: Kind } & (
  EffectDeclarations[Kind] extends { of: infer Part extends keyof Input<Kind> }
    ? Kept<Input<Kind>[Part], EffectDeclarations[Kind]["fields"]>
    : EffectDeclarations[Kind] extends { each: { list: infer List extends keyof Input<Kind>; fields: infer Each } }
      ? Kept<Omit<Input<Kind>, "kind" | List>, EffectDeclarations[Kind]["fields"]>
        & Kept<Input<Kind>[List] extends readonly (infer Item)[] ? Item : never, Each>
      : never
);

/** What events keep of the effects declared here. */
export type DeclaredEffectRecord = { [Kind in DeclaredKind]: RecordOf<Kind> }[DeclaredKind];

type Rules = Readonly<Record<string, Logged>>;
type Loose = Readonly<Record<string, unknown>>;
type LooseDeclaration = { of?: string; fields: Rules; each?: { list: string; fields: Rules } };

const looseDeclaration = (kind: string): LooseDeclaration => effectDeclarations[kind as DeclaredKind] as LooseDeclaration;

/** The fields the rules keep. A masked value that is empty stays so: that nothing was there is no secret. */
function kept(source: Loose, rules: Rules): Record<string, unknown> {
  return Object.fromEntries(Object.entries(rules)
    .filter(([name, rule]) => rule.log !== "omit" && source[name] !== undefined)
    .map(([name, rule]) => [name, rule.log === "mask" && source[name] !== null ? MASKED : source[name]]));
}

/** The records an event keeps of a declared effect: made from its declaration alone. */
export function declaredRecords(effect: DeclaredEffect): DeclaredEffectRecord[] {
  const declaration = looseDeclaration(effect.kind);
  const input = effect as unknown as Loose;
  const own = kept(declaration.of ? input[declaration.of] as Loose : input, declaration.fields);
  const records = declaration.each
    ? (input[declaration.each.list] as Loose[]).map((item) => ({ kind: effect.kind, ...own, ...kept(item, declaration.each!.fields) }))
    : [{ kind: effect.kind, ...own }];
  return records as unknown as DeclaredEffectRecord[];
}

/** The ids of one sort a declared effect's record points at, for saying their names. */
export function declaredRefs(record: { kind: string }, ref: FieldRef): string[] {
  if (!(record.kind in effectDeclarations)) return [];
  const declaration = looseDeclaration(record.kind);
  return Object.entries({ ...declaration.fields, ...declaration.each?.fields })
    .filter(([, rule]) => rule.ref === ref)
    .map(([name]) => (record as unknown as Loose)[name])
    .filter((id): id is string => typeof id === "string");
}

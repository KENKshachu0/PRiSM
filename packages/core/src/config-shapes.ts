/**
 * What the log keeps of the keys inside a JSON column. Under a declared shape every key says so itself, and one that does not
 * is said as `***`: a credential nobody declared stays out of the log. Next to the schema each describes, the server checks
 * with `satisfies Shape<…>` that no key was left out.
 *
 * A JSON column with no shape here still goes by the older rule, which guesses credentials by their key's name.
 */
import type { FieldLog } from "./effect-declarations";

/** Every key of every member of a union. */
type Keys<T> = T extends unknown ? keyof T : never;
type ValueOf<T, Key> = T extends unknown ? (Key extends keyof T ? T[Key] : never) : never;

/** How one value is kept. A value with keys of its own says it for each of them, unless it is masked or left out whole. */
export type Rule<Value> =
  Value extends readonly (infer Item)[]
    ? Item extends object
      ? { readonly log: "mask" | "omit" } | { readonly log: "show"; readonly each: Shape<Item> }
      : { readonly log: FieldLog }
    : Value extends object
      // Keys that are not known ahead, such as template names, are kept or not as one.
      ? string extends keyof Value
        ? { readonly log: FieldLog }
        : { readonly log: "mask" | "omit" } | { readonly log: "show"; readonly fields: Shape<Value> }
      : { readonly log: FieldLog };

/** A rule for every key a structure has: leaving one out does not compile. */
export type Shape<T> = { readonly [Key in Keys<T>]: Rule<NonNullable<ValueOf<T, Key>>> };

export type LooseRule = { readonly log: FieldLog; readonly each?: LooseShape; readonly fields?: LooseShape };
export type LooseShape = Readonly<Record<string, LooseRule>>;

const hinataIo = {
  transport: { log: "show" },
  keys: { log: "show", each: { id: { log: "show" }, name: { log: "show" }, key: { log: "show" } } },
  nodeId: { log: "show" },
  channel: { log: "mask" },
} as const;

/** The settings of each capability that has declared its shape. */
export const capabilityShapes = { hinata_io: hinataIo } as const;

/** The shape a JSON column of a config row goes by, when it has declared one. */
export function configShape(entity: string, key: Readonly<Record<string, string>> | undefined, column: string): LooseShape | undefined {
  return entity === "capability" && column === "config_json" && key
    ? (capabilityShapes as Readonly<Record<string, LooseShape>>)[key.capability!]
    : undefined;
}

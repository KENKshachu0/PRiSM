/**
 * One way to say what the log keeps of a structure, used for what effects are given and for the keys inside JSON columns.
 * Every key says it for itself: `show` keeps the value, `mask` keeps only `***`, `omit` keeps nothing, and `count` keeps
 * how many a list has.
 */
export type FieldLog = "show" | "mask" | "omit" | "count";

export const MASKED = "***";

/** Every key of every member of a union. */
export type Keys<T> = T extends unknown ? keyof T : never;
type ValueOf<T, Key> = T extends unknown ? (Key extends keyof T ? T[Key] : never) : never;

type Plain = string | number | boolean | bigint | symbol | Date | null | undefined;
type Whole = { readonly log: "show" | "mask" | "omit" };
type Hidden = { readonly log: "mask" | "omit" };

/**
 * How one value is kept. A value with keys of its own says it for each of them, unless it is masked or left out whole.
 * Keys that are not known ahead, such as template names, are kept or not as one.
 */
export type Rule<Value> =
  [Value] extends [Plain] ? Whole
    : [Value] extends [readonly (infer Item)[]]
      ? Hidden | { readonly log: "count" } | ([Item] extends [Plain] ? { readonly log: "show" } : { readonly log: "show"; readonly each: Shape<Item> })
      : [keyof Value] extends [never] ? Whole
        : string extends keyof Value ? Whole
          : Hidden | { readonly log: "show"; readonly fields: Shape<Value> };

/** A rule for every key a structure has: leaving one out does not compile. */
export type Shape<T> = { readonly [Key in Keys<T>]: Rule<NonNullable<ValueOf<T, Key>>> };

export type LooseRule = {
  readonly log: FieldLog;
  readonly each?: LooseShape;
  readonly fields?: LooseShape;
  /** Where a declared write puts the value; `null` for one it does not store. */
  readonly column?: string | null;
  /** Stored as JSON, whatever it is. */
  readonly json?: true;
  /** The column picks the row, and is not written over. */
  readonly key?: true;
};
export type LooseShape = Readonly<Record<string, LooseRule>>;

type KeptValue<T, R> =
  T extends null | undefined ? T
    : R extends { log: "mask" } ? typeof MASKED
      : R extends { log: "count" } ? number
        : R extends { fields: infer Fields } ? Kept<T, Fields>
          : R extends { each: infer Fields } ? (T extends readonly (infer Item)[] ? Kept<Item, Fields>[] : never)
            : T;

/** What a structure keeps in the log under these rules: what is left out is not there to be read. */
export type Kept<T, Fields> = T extends unknown
  ? { [Name in keyof T as Name extends keyof Fields ? (Fields[Name] extends { log: "omit" } ? never : Name) : never]:
      KeptValue<T[Name], Fields[Name & keyof Fields]> }
  : never;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date);

const nothing = (value: unknown) => value === undefined || value === null || value === ""
  || (Array.isArray(value) && !value.length) || (isObject(value) && !Object.keys(value).length);

/**
 * A value as its rule lets the log keep it: one with no rule is masked, so what nobody declared stays out. A masked value
 * that is empty stays so: that nothing was there is no secret.
 */
export function keptValue(value: unknown, rule: LooseRule | undefined): unknown {
  if (value === undefined || value === null) return value;
  if (!rule || rule.log === "mask") return nothing(value) ? value : MASKED;
  if (rule.log === "count") return Array.isArray(value) ? value.length : MASKED;
  if (rule.each) return Array.isArray(value) ? value.map((item) => (isObject(item) ? keptFields(item, rule.each!) : MASKED)) : MASKED;
  if (rule.fields) return isObject(value) ? keptFields(value, rule.fields) : MASKED;
  return value;
}

/** The keys of a structure as its shape lets the log keep them. */
export function keptFields(source: Readonly<Record<string, unknown>>, shape: LooseShape): Record<string, unknown> {
  return Object.fromEntries(Object.entries(source)
    .filter(([name, value]) => value !== undefined && shape[name]?.log !== "omit")
    .map(([name, value]) => [name, keptValue(value, shape[name])]));
}

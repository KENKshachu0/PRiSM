/**
 * Every effect, declared. A kind of change is a member of `EventEffect` and one declaration here: one without the other
 * does not compile. SQL that a declaration asks for by name is the storage adapter's to provide.
 */
import { configAction, configChanges, type ConfigRow } from "../config-changes";
import type { EventEffect } from "../shop-event-effects";
import { bill, pricing_schedule, seat, visit } from "./billing";
import type { EffectKind, EffectLabelContext, Ref, Saying, ConfigIdentity, CustomWrite, RowWrite } from "./declare";
import { staff_access } from "./members";
import { binding_code, cashier_card, identity_conversion, player, player_card, player_delete, player_identity, player_update } from "./players";
import { kiosk_cart, occupancy, receipt_closed, stock } from "./resources";
import {
  app_setting, asset_definition, config, configRecord, present, pricing_effect, pricing_plan, redeem_code, type ConfigRecordBody,
} from "./setup";
import { keptFields, type LooseShape } from "./shape";
import { asset, claim, payment, proofs, redeem_codes } from "./wallet";

export * from "./declare";
export * from "./shape";
export { maskedRedeemCode } from "./setup";

export const effectDeclarations = {
  asset, claim, payment, proofs, redeem_codes,
  player, player_update, player_delete, player_identity, identity_conversion, binding_code, player_card, cashier_card,
  visit, seat, bill, pricing_schedule,
  stock, receipt_closed, kiosk_cart, occupancy,
  staff_access,
  config, pricing_plan, pricing_effect, asset_definition, present, redeem_code, app_setting,
} as const satisfies Record<EffectKind, unknown>;

export type EffectDeclarations = typeof effectDeclarations;

/** The kinds that leave records of their own. The rest are rows of the shop's setup, recorded as `config`. */
type RecordingKind = { [Kind in EffectKind]: EffectDeclarations[Kind] extends { record: unknown } ? Kind : never }[EffectKind];

type BodyOf<Kind extends RecordingKind> = EffectDeclarations[Kind] extends { describe(record: infer Body, names: EffectLabelContext): unknown }
  ? Body : never;

type Tagged<Kind, Body> = Body extends unknown ? { kind: Kind } & Body : never;

/** What an event keeps saying one of its effects did. */
export type EventEffectRecord =
  | { [Kind in RecordingKind]: Tagged<Kind, BodyOf<Kind>> }[RecordingKind]
  | ({ kind: "config" } & ConfigRecordBody);

type LooseDeclaration = {
  fields?: LooseShape;
  record?: (kept: unknown) => object | readonly object[];
  write: RowWrite | CustomWrite | { rows: string };
  identify?: (effect: EventEffect) => ConfigIdentity;
};

const configKind: EventEffectRecord["kind"] = "config";

/** A declaration read without knowing which effect it is for, as whatever carries effects out does. */
export const declarationOf = (effect: { kind: EffectKind }) => effectDeclarations[effect.kind] as unknown as LooseDeclaration;

/** The records an event keeps of an effect that has its own: made from its declaration alone. */
export function declaredRecords(effect: EventEffect): EventEffectRecord[] {
  const declaration = declarationOf(effect);
  const { kind, ...given } = effect;
  const made = declaration.record!(keptFields(given, declaration.fields!));
  return [made].flat().map((body) => ({ kind, ...body }) as unknown as EventEffectRecord);
}

/** What an event keeps of a row of the shop's setup; nothing for a row left as it was. */
export function configRecords(identity: ConfigIdentity, before: ConfigRow | null, after: ConfigRow | null): EventEffectRecord[] {
  const { entity, key, name } = identity;
  const changes = configChanges(entity, before, after, key);
  const action = configAction(before, after);
  if (action === "updated" && !changes.length) return [];
  return [{ kind: "config", entity, id: Object.values(key).join("/"), name, action, changes }];
}

/** What the log calls the thing an effect edits, when it edits something with a name. */
export const effectName = (effect: EventEffect) => declarationOf(effect).identify?.(effect).name ?? "";

const sayingOf = (kind: EventEffectRecord["kind"]) =>
  (kind === configKind ? configRecord : effectDeclarations[kind]) as unknown as Saying<object>;

/** Every kind a record can be of. */
export const recordKinds: readonly EventEffectRecord["kind"][] = [
  ...(Object.keys(effectDeclarations) as EffectKind[]).filter((kind): kind is RecordingKind => "record" in effectDeclarations[kind]),
  configKind,
];

/** The ids of one sort a record points at, for looking up their names. */
export function recordRefs(record: EventEffectRecord, ref: Ref): string[] {
  return Object.entries(sayingOf(record.kind).refs ?? {})
    .filter(([, sort]) => sort === ref)
    .map(([field]) => (record as unknown as Record<string, unknown>)[field])
    .filter((id): id is string => typeof id === "string" && !!id);
}

/** Human-readable description of one recorded effect. */
export type EffectDescription = {
  kind: EventEffectRecord["kind"];
  /** What this sort of change is called, such as "资产变动". */
  label: string;
  /** A template with `{param}` places, as the effect declares it. */
  template: string;
  params: Record<string, string>;
  /** The template filled in. */
  text: string;
};

export function describeEventEffect(record: EventEffectRecord, names: EffectLabelContext = {}): EffectDescription {
  const saying = sayingOf(record.kind);
  const { template, params } = saying.describe(record, names);
  return {
    kind: record.kind,
    label: saying.label,
    template,
    params,
    text: template.replace(/\{(\w+)\}/g, (_, key: string) => params[key] ?? ""),
  };
}

export function describeEventEffects(records: readonly EventEffectRecord[] | undefined, names: EffectLabelContext = {}): EffectDescription[] {
  return records?.length ? records.map((record) => describeEventEffect(record, names)) : [];
}

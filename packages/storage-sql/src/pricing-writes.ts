import { centsOf, type EventEffect, type PricingConfig, type PricingEffect } from "@prism/core";
import { mapEffectConfigMoney, serializePricingConfigProviderJson, type SqlStatement } from "./repositories";

/** A plan as its row keeps it, without its id. */
export function pricingPlanRow(config: PricingConfig) {
  return {
    kind: config.kind,
    name: config.name,
    enabled: config.enabled ? 1 : 0,
    status: config.status ?? "active",
    provider_json: JSON.stringify(serializePricingConfigProviderJson(config)),
    created_at: config.createdAt.toISOString(),
    updated_at: config.updatedAt.toISOString(),
  };
}

/** A billing effect as its row keeps it, without its id. */
export function pricingEffectRow(effect: PricingEffect) {
  return {
    name: effect.name,
    type: effect.type,
    scope: effect.scope,
    value: effect.value == null ? null : centsOf(effect.value),
    consumable: effect.consumable ? 1 : 0,
    limit_per_day: effect.limitPerDay ?? null,
    active_at: effect.activeAt?.toISOString() ?? null,
    expires_at: effect.expiresAt?.toISOString() ?? null,
    status: effect.status ?? "active",
    config_json: effect.config ? JSON.stringify(mapEffectConfigMoney(effect.config, centsOf)) : null,
  };
}

/**
 * What one step of a scheduled price change writes. A step that applies one goes after the plans and bindings it puts in
 * place, in the same commit: the entry names the release those left the shop on.
 */
export function pricingScheduleStatements(
  shop: string,
  { changeId, step }: Extract<EventEffect, { kind: "pricing_schedule" }>,
  at: Date,
): SqlStatement[] {
  const stamp = at.toISOString();
  const release = `(SELECT release_id FROM pricing_release_heads WHERE shop_id = ${shop})`;
  const pending = `WHERE shop_id = ${shop} AND id = ? AND status = 'pending'`;
  switch (step.action) {
    case "scheduled":
      return [{
        sql: `INSERT INTO pricing_changes(shop_id, id, status, source, effective_at, target_json, restored_from, note,
                actor_id, actor_name, created_at, updated_at)
              VALUES (${shop}, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [changeId, step.source, step.effectiveAt, step.target, step.restoredFrom, step.note, step.actorId, step.actorName, stamp, stamp],
      }];
    case "edited":
      return [{
        sql: `UPDATE pricing_changes SET effective_at = ?, target_json = ?, note = ?, updated_at = ? ${pending}`,
        params: [step.effectiveAt, step.target, step.note, stamp, changeId],
      }];
    case "carried":
      return [{ sql: `UPDATE pricing_changes SET target_json = ?, updated_at = ? ${pending}`, params: [step.target, stamp, changeId] }];
    case "cancelled":
      return [{
        sql: `UPDATE pricing_changes SET status = 'cancelled', updated_at = ? WHERE shop_id = ${shop} AND id = ? AND status IN ('pending', 'failed')`,
        params: [stamp, changeId],
      }];
    case "applied": {
      const { created } = step;
      return [created ? {
        sql: `INSERT INTO pricing_changes(shop_id, id, status, source, effective_at, applied_at, release_id, bindings_json, notes_json,
                restored_from, note, actor_id, actor_name, created_at, updated_at)
              VALUES (${shop}, ?, 'applied', ?, ?, ?, ${release}, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [changeId, created.source, step.effectiveAt, stamp, step.bindings, step.notes, created.restoredFrom, created.note,
          created.actorId, created.actorName, stamp, stamp],
      } : {
        sql: `UPDATE pricing_changes SET status = 'applied', effective_at = ?, applied_at = ?, release_id = ${release},
                bindings_json = ?, target_json = NULL, notes_json = ?, updated_at = ? ${pending}`,
        params: [step.effectiveAt, stamp, step.bindings, step.notes, stamp, changeId],
      }];
    }
    case "failed": {
      const { created } = step;
      return [created ? {
        sql: `INSERT INTO pricing_changes(shop_id, id, status, source, effective_at, target_json, error_code, notes_json,
                restored_from, note, actor_id, actor_name, created_at, updated_at)
              VALUES (${shop}, ?, 'failed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [changeId, created.source, step.effectiveAt, created.target, step.code, step.notes, created.restoredFrom, created.note,
          created.actorId, created.actorName, stamp, stamp],
      } : {
        sql: `UPDATE pricing_changes SET status = 'failed', effective_at = ?, error_code = ?, notes_json = ?, updated_at = ? ${pending}`,
        params: [step.effectiveAt, step.code, step.notes, stamp, changeId],
      }];
    }
  }
}

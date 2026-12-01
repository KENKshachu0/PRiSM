import type { D1DatabaseLike } from "@prism/adapter-d1";
import { declaredRefs, type DeviceEvent, type EffectLabelContext, type EventEffectRecord } from "@prism/core";

/** The resources an effect's record points at. The kinds named here are those not declared yet. */
export function effectResourceIds(effect: EventEffectRecord): string[] {
  if (effect.kind === "seat") return [effect.resourceId, effect.leftResourceId].filter((id): id is string => Boolean(id));
  if (effect.kind === "receipt_closed" || effect.kind === "kiosk_cart" || effect.kind === "occupancy") return [effect.resourceId];
  return declaredRefs(effect, "resource");
}

/**
 * Batch-resolves human-readable names (assets, presents, pricing plans, resources)
 * referenced by `event.effects` so both operation history APIs and bot announcements
 * render identical self-declared effect descriptions without N+1 queries.
 */
export async function resolveEffectLabelContext(
  db: D1DatabaseLike,
  shopId: string,
  events: readonly DeviceEvent[],
  existingResourceNames?: ReadonlyMap<string, string>,
): Promise<EffectLabelContext> {
  const hasAssetEffects = events.some((event) => event.effects?.some((effect) => effect.kind === "asset"));
  const presentIds = [...new Set(events.flatMap((event) => (event.effects ?? []).flatMap((effect) => declaredRefs(effect, "present"))))];
  const planIds = [...new Set(
    events.flatMap((event) =>
      (event.effects ?? []).flatMap((effect) => (effect.kind === "visit" && effect.planId ? [effect.planId] : [])),
    ),
  )];
  const missingResourceIds = [...new Set(events.flatMap((event) => (event.effects ?? []).flatMap(effectResourceIds)))]
    .filter((id) => !existingResourceNames?.has(id));

  const [assetRows, presentRows, planRows, resourceRows] = await Promise.all([
    hasAssetEffects
      ? db.prepare("SELECT type, code, name FROM asset_definitions WHERE shop_id=?")
          .bind(shopId)
          .all<{ type: string; code: string; name: string }>()
          .catch(() => ({ results: [] as { type: string; code: string; name: string }[] }))
      : Promise.resolve({ results: [] as { type: string; code: string; name: string }[] }),
    presentIds.length
      ? db.prepare("SELECT id, name FROM presents WHERE shop_id=? AND id IN (SELECT value FROM json_each(?))")
          .bind(shopId, JSON.stringify(presentIds))
          .all<{ id: string; name: string }>()
          .catch(() => ({ results: [] as { id: string; name: string }[] }))
      : Promise.resolve({ results: [] as { id: string; name: string }[] }),
    planIds.length
      ? db.prepare("SELECT id, name FROM pricing_configs WHERE shop_id=? AND id IN (SELECT value FROM json_each(?))")
          .bind(shopId, JSON.stringify(planIds))
          .all<{ id: string; name: string }>()
          .catch(() => ({ results: [] as { id: string; name: string }[] }))
      : Promise.resolve({ results: [] as { id: string; name: string }[] }),
    missingResourceIds.length
      ? db.prepare("SELECT id, name FROM machines WHERE shop_id=? AND id IN (SELECT value FROM json_each(?))")
          .bind(shopId, JSON.stringify(missingResourceIds))
          .all<{ id: string; name: string }>()
          .catch(() => ({ results: [] as { id: string; name: string }[] }))
      : Promise.resolve({ results: [] as { id: string; name: string }[] }),
  ]);

  const assetNames = new Map(assetRows.results.map((row) => [`${row.type}:${row.code}`, row.name]));
  const presentNames = new Map(presentRows.results.map((row) => [row.id, row.name]));
  const planNames = new Map(planRows.results.map((row) => [row.id, row.name]));
  const resourceNames = new Map<string, string>(existingResourceNames ?? []);
  for (const row of resourceRows.results) resourceNames.set(row.id, row.name);

  return {
    assetName: (type, code) => assetNames.get(`${type}:${code}`),
    presentName: (id) => presentNames.get(id),
    planName: (id) => planNames.get(id),
    resourceName: (id) => resourceNames.get(id),
  };
}

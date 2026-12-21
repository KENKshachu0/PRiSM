import type { D1DatabaseLike } from "@prism/adapter-d1";
import { recordRefs, type DeviceEvent, type EffectLabelContext, type EventEffectRecord, type Ref } from "@prism/core";

/** The resources an effect's record points at, as its declaration says. */
export const effectResourceIds = (effect: EventEffectRecord): string[] => recordRefs(effect, "resource");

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
  const records = events.flatMap((event) => event.effects ?? []);
  const pointedAt = (ref: Ref) => [...new Set(records.flatMap((record) => recordRefs(record, ref)))];
  // An asset is named by its type and code together, so all of the shop's definitions are read when any is pointed at.
  const namesAssets = pointedAt("asset").length > 0;
  const presentIds = pointedAt("present");
  const planIds = pointedAt("plan");
  const missingResourceIds = pointedAt("resource")
    .filter((id) => !existingResourceNames?.has(id));

  const [assetRows, presentRows, planRows, resourceRows, botRows] = await Promise.all([
    namesAssets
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
    missingResourceIds.length
      ? db.prepare("SELECT id, name FROM shop_bots WHERE shop_id=? AND id IN (SELECT value FROM json_each(?))")
          .bind(shopId, JSON.stringify(missingResourceIds))
          .all<{ id: string; name: string }>()
          .catch(() => ({ results: [] as { id: string; name: string }[] }))
      : Promise.resolve({ results: [] as { id: string; name: string }[] }),
  ]);

  const assetNames = new Map(assetRows.results.map((row) => [`${row.type}:${row.code}`, row.name]));
  const presentNames = new Map(presentRows.results.map((row) => [row.id, row.name]));
  const planNames = new Map(planRows.results.map((row) => [row.id, row.name]));
  const resourceNames = new Map<string, string>(existingResourceNames ?? []);
  for (const row of botRows.results) resourceNames.set(row.id, row.name);
  for (const row of resourceRows.results) resourceNames.set(row.id, row.name);

  return {
    assetName: (type, code) => assetNames.get(`${type}:${code}`),
    presentName: (id) => presentNames.get(id),
    planName: (id) => planNames.get(id),
    resourceName: (id) => resourceNames.get(id),
  };
}

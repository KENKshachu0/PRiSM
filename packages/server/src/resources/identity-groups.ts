import { shopReads } from "../events/shop-repositories.js";
import { platformIdentitySql } from "./platform-identities.js";
/**
 * Which identity groups a player is in. This is the one place the platform
 * answers that: a feature that is open to some players only names group ids and
 * asks here. See `docs/identity-groups.md`.
 */
import { type D1DatabaseLike } from "@prism/adapter-d1";
import { createAvailableAssetReader } from "@prism/application";
import { identityGroupIdsOf, type IdentityGroup } from "@prism/core";

export async function listIdentityGroups(db: D1DatabaseLike, shopId: string): Promise<IdentityGroup[]> {
  const rows = await db.prepare("SELECT id,name,assets_json AS assets FROM identity_groups WHERE shop_id=? ORDER BY created_at,id")
    .bind(shopId).all<{ id: string; name: string; assets: string }>();
  return (rows.results ?? []).map((row) => ({ id: row.id, name: row.name, assets: JSON.parse(row.assets) as IdentityGroup["assets"] }));
}

/**
 * The ids of the groups an active player is in now. What a player holds counts
 * whether or not their backpack shows it; a holding or asset that is not in
 * effect (not yet, expired, archived, used up) does not.
 */
export async function playerIdentityGroupIds(db: D1DatabaseLike, shopId: string, playerId: string, now = new Date()): Promise<Set<string>> {
  // A disabled or unknown player, or one the shop requires to bind a platform identity and who has none, has no
  // standing here: no group, and so no free identity rule, applies. Their plan falls back to the group's own. When 
  //that fallback bills them, the entry checks (disabled, binding required) refuse them as for any billed resource; a free fallback keeps the pre-existing free-machine behavior, where no gate applies.
  const player = await db.prepare(
    `SELECT p.status AS status, COALESCE(b.identity_binding_required, 1) AS required,
      EXISTS(SELECT 1 FROM player_identities pi WHERE pi.shop_id=p.shop_id AND pi.player_id=p.id AND ${platformIdentitySql("pi")}) AS bound
     FROM players p LEFT JOIN shop_billing_settings b ON b.shop_id=p.shop_id WHERE p.shop_id=? AND p.id=?`,
  ).bind(shopId, playerId).first<{ status: string; required: number; bound: number }>();
  if (player?.status !== "active" || (player.required && !player.bound)) return new Set();
  const groups = await listIdentityGroups(db, shopId);
  if (!groups.length) return new Set();
  const repos = shopReads({ db, shopId, now: () => now });
  const held = await createAvailableAssetReader({ assets: repos.assets, assetDefinitions: repos.assetDefinitions, now: () => now })
    .listPlayerAvailableAssets(playerId, { includeHidden: true });
  return identityGroupIdsOf(groups, held.map((asset) => asset.holding));
}

/** The resources whose configuration names this group, by name. */
export async function resourcesUsingIdentityGroup(db: D1DatabaseLike, shopId: string, groupId: string): Promise<string[]> {
  const rows = await db.prepare(
    `SELECT m.name,c.config_json AS config FROM device_capabilities c JOIN machines m ON m.shop_id=c.shop_id AND m.id=c.device_id
     WHERE c.shop_id=? AND c.capability='host' ORDER BY m.name`,
  ).bind(shopId).all<{ name: string; config: string }>();
  const pricingGroups = await db.prepare(
    `SELECT name FROM resource_groups WHERE shop_id=? AND EXISTS (
      SELECT 1 FROM json_each(identity_pricing_rules_json) rule, json_each(json_extract(rule.value, '$.identityGroupIds')) member
      WHERE member.value=?) ORDER BY name`,
  ).bind(shopId, groupId).all<{ name: string }>();
  const scheduled = await db.prepare(`SELECT id FROM pricing_changes WHERE shop_id=? AND status='pending' AND EXISTS (
    SELECT 1 FROM json_each(json_extract(target_json, '$.bindings.groupIdentityPricingRules')) resource_group,
      json_each(resource_group.value) rule, json_each(json_extract(rule.value, '$.identityGroupIds')) member
    WHERE member.value=?) ORDER BY effective_at,id`).bind(shopId, groupId).all<{ id: string }>();
  return [
    ...(rows.results ?? []).filter((row) => groupIdsInPrograms(JSON.parse(row.config)?.programs).includes(groupId)).map((row) => row.name),
    ...(pricingGroups.results ?? []).map((row) => `资源组「${row.name}」的身份计费规则`),
    ...(scheduled.results ?? []).map((row) => `待生效调价计划「${row.id}」的身份计费规则`),
  ];
}

/** Every group id a launcher's program list names. */
export function groupIdsInPrograms(programs: unknown): string[] {
  if (!Array.isArray(programs)) return [];
  return programs.flatMap((program: { access?: { mode?: string; groupIds?: string[] } }) =>
    program?.access?.mode === "groups" ? program.access.groupIds ?? [] : []);
}

/** Whether every group a program list names exists at this shop. */
export async function programGroupsExist(db: D1DatabaseLike, shopId: string, programs: unknown): Promise<boolean> {
  const named = groupIdsInPrograms(programs);
  if (!named.length) return true;
  const known = new Set((await listIdentityGroups(db, shopId)).map((group) => group.id));
  return named.every((id) => known.has(id));
}

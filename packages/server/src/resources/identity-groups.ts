import { shopReads } from "../events/shop-repositories.js";
/**
 * Which identity groups a player is in. This is the one place the platform
 * answers that: a feature that is open to some players only names group ids and
 * asks here. See `docs/identity-groups.md`.
 */
import { type D1DatabaseLike } from "@prism/adapter-d1";
import { createAvailableAssetReader } from "@prism/application";
import { identityGroupIdsOf, PrismDomainError, type IdentityGroup, type PricingConfig } from "@prism/core";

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
  if (!playerId) return new Set();
  const repos = shopReads({ db, shopId, now: () => now });
  const [player, groups] = await Promise.all([repos.players.findById(playerId), listIdentityGroups(db, shopId)]);
  if (player?.status !== "active" || !groups.length) return new Set();
  const held = await createAvailableAssetReader({ assets: repos.assets, assetDefinitions: repos.assetDefinitions, now: () => now })
    .listPlayerAvailableAssets(playerId, { includeHidden: true });
  return identityGroupIdsOf(groups, held.map((asset) => asset.holding));
}

export async function assertPricingIdentityGroups(db: D1DatabaseLike, shopId: string, configs: readonly PricingConfig[]): Promise<void> {
  const ids = new Set(configs.flatMap(config =>
    config.kind === "time.priority" && config.status !== "archived"
      ? config.provider.identityTiers?.flatMap(tier => [...tier.identityGroupIds]) ?? [] : []));
  if (!ids.size) return;
  const known = new Set((await listIdentityGroups(db, shopId)).map(group => group.id));
  if ([...ids].some(id => !known.has(id))) {
    throw new PrismDomainError("计费档位引用的身份组不存在。", "IDENTITY_GROUP_NOT_FOUND");
  }
}

export async function pricingUsingIdentityGroup(db: D1DatabaseLike, shopId: string, groupId: string): Promise<string[]> {
  const [plans, pending] = await Promise.all([
    db.prepare(`SELECT name FROM pricing_configs p WHERE p.shop_id=? AND p.kind='time.priority' AND p.status<>'archived'
      AND EXISTS (SELECT 1 FROM json_each(p.provider_json,'$.identityTiers') tier
        JOIN json_each(tier.value,'$.identityGroupIds') member WHERE member.value=?) ORDER BY name`)
      .bind(shopId, groupId).all<{ name: string }>(),
    db.prepare(`SELECT id FROM pricing_changes c WHERE c.shop_id=? AND c.status='pending'
      AND EXISTS (SELECT 1 FROM json_each(c.target_json,'$.configs') plan
        JOIN json_each(json_extract(plan.value,'$.provider_json'),'$.identityTiers') tier
        JOIN json_each(tier.value,'$.identityGroupIds') member
        WHERE json_extract(plan.value,'$.status')<>'archived' AND member.value=?) ORDER BY effective_at,id`)
      .bind(shopId, groupId).all<{ id: string }>(),
  ]);
  return [
    ...plans.results.map(plan => `计费方案「${plan.name}」`),
    ...pending.results.map(change => `待生效调价计划「${change.id}」`),
  ];
}

/** The resources whose configuration names this group, by name. */
export async function resourcesUsingIdentityGroup(db: D1DatabaseLike, shopId: string, groupId: string): Promise<string[]> {
  const rows = await db.prepare(
    `SELECT m.name,c.config_json AS config FROM device_capabilities c JOIN machines m ON m.shop_id=c.shop_id AND m.id=c.device_id
     WHERE c.shop_id=? AND c.capability='host' ORDER BY m.name`,
  ).bind(shopId).all<{ name: string; config: string }>();
  return (rows.results ?? []).filter((row) => groupIdsInPrograms(JSON.parse(row.config)?.programs).includes(groupId)).map((row) => row.name);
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

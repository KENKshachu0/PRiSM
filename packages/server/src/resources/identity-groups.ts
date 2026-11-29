/**
 * Which identity groups a player is in. This is the one place the platform
 * answers that: a feature that is open to some players only names group ids and
 * asks here. See `docs/identity-groups.md`.
 */
import { createD1Executor, type D1DatabaseLike } from "@prism/adapter-d1";
import { createAvailableAssetReader } from "@prism/application";
import { identityGroupIdsOf, type IdentityGroup } from "@prism/core";
import { createSqlRepositories } from "@prism/storage-sql";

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
  const groups = await listIdentityGroups(db, shopId);
  if (!groups.length) return new Set();
  const repos = createSqlRepositories({ executor: createD1Executor(db, shopId), id: () => crypto.randomUUID(), now: () => now });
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

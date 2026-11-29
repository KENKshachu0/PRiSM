import type { AssetHolding } from "./assets";

/**
 * A shop's named set of players, decided by what they hold: anyone holding any
 * one of its assets belongs. Nobody is listed by hand — granting or revoking an
 * asset is how someone joins or leaves, and an expiring asset ends membership.
 */
export type IdentityGroup = {
  id: string;
  name: string;
  assets: Array<{ type: string; code: string }>;
};

/**
 * The groups these holdings put a player in. `held` must already be only what
 * counts now (see `evaluateAssetHoldingAvailability`); nothing is consumed.
 */
export function identityGroupIdsOf(
  groups: readonly IdentityGroup[],
  held: readonly Pick<AssetHolding, "assetType" | "assetCode">[],
): Set<string> {
  const keys = new Set(held.map((holding) => `${holding.assetType}\u0000${holding.assetCode}`));
  return new Set(
    groups
      .filter((group) => group.assets.some((asset) => keys.has(`${asset.type}\u0000${asset.code}`)))
      .map((group) => group.id),
  );
}

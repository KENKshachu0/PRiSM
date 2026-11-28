import type { D1DatabaseLike } from "@prism/adapter-d1";

/** What a redeemed code or a purchase gave, in the units a player reads. */
export type RechargeGrant = { assetType: string; assetCode: string; quantity: number };

/** A recharge that has just happened, however it was paid for. */
export type RechargeDone = {
  source: "redeem" | "purchase";
  presentName: string;
  /** In cents; a purchase only. */
  price?: number;
  orderId?: string;
  grants: RechargeGrant[];
};

export type RechargeReceipt = Omit<RechargeDone, "grants"> & {
  items: Array<RechargeGrant & { name: string; owned: number | null }>;
};

/** Money is kept to cents: adding natural amounts must not leave a float's tail. */
const sum = (values: number[]) => Math.round(values.reduce((total, value) => total + value, 0) * 100) / 100;

/**
 * Names what was granted and says how much of each the player has now, from the same holdings the
 * wallet shows. Assets hidden from players stay off it.
 */
export async function buildRechargeReceipt(
  db: D1DatabaseLike,
  shopId: string,
  done: RechargeDone,
  holdings: Array<{ assetType?: string; assetCode: string; quantity: number }>,
): Promise<RechargeReceipt> {
  const rows = await db.prepare("SELECT type,code,name,metadata_json FROM asset_definitions WHERE shop_id=?")
    .bind(shopId).all<{ type: string; code: string; name: string; metadata_json: string | null }>();
  const key = (type: string | undefined, code: string) => `${type}:${code}`;
  const definitions = new Map((rows.results ?? []).map((row) => [key(row.type, row.code), row]));
  const hidden = (metadata: string | null) => {
    try { return JSON.parse(metadata ?? "null")?.hiddenFromPlayer === true; } catch { return false; }
  };
  const { grants, ...rest } = done;
  const granted = [...new Set(grants.map((grant) => key(grant.assetType, grant.assetCode)))];
  return {
    ...rest,
    items: granted.flatMap((id) => {
      const entries = grants.filter((grant) => key(grant.assetType, grant.assetCode) === id);
      const { assetType, assetCode } = entries[0]!;
      const definition = definitions.get(id);
      if (!definition || hidden(definition.metadata_json)) return [];
      const owned = holdings.filter((holding) => key(holding.assetType, holding.assetCode) === id);
      return [{
        assetType, assetCode, name: definition.name,
        quantity: sum(entries.map((entry) => entry.quantity)),
        owned: owned.length ? sum(owned.map((holding) => holding.quantity)) : null,
      }];
    }),
  };
}

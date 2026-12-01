import type { AssetDefinition, Present, RedeemCode } from "@prism/core";
import { serializePresentGrants, type SqlStatement } from "./repositories";

/** An asset definition as its row keeps it, without its type and code. */
export function assetDefinitionRow(definition: AssetDefinition) {
  return {
    name: definition.name,
    stackable: definition.stackable ? 1 : 0,
    status: definition.status ?? "active",
    pricing_effect_id: definition.pricingEffectId ?? null,
    active_at: definition.activeAt?.toISOString() ?? null,
    expires_at: definition.expiresAt?.toISOString() ?? null,
    metadata_json: definition.metadata ? JSON.stringify(definition.metadata) : null,
  };
}

/** A present as its row keeps it, without its id. */
export function presentRow(present: Present) {
  return {
    name: present.name,
    once_per_player: present.oncePerPlayer ? 1 : 0,
    active_at: present.activeAt?.toISOString() ?? null,
    expires_at: present.expiresAt?.toISOString() ?? null,
    status: present.status ?? "active",
    grants_json: JSON.stringify(serializePresentGrants(present.grants)),
  };
}

/** A redeem code as its row keeps it, without its id. */
export function redeemCodeRow(code: RedeemCode) {
  return {
    code: code.code,
    present_id: code.presentId,
    active_at: code.activeAt?.toISOString() ?? null,
    expires_at: code.expiresAt?.toISOString() ?? null,
    max_use_count: code.maxUseCount,
  };
}

/** What the log calls a redeem code: enough of it to tell it apart, not enough to redeem it. */
export const maskedRedeemCode = (code: string) => `…${code.slice(-Math.min(4, Math.floor(code.length / 2)))}`;

/** New codes, a hundred bound values to a statement. One already in use breaks its uniqueness, and with it the whole commit. */
export function redeemCodeInserts(shop: string, codes: readonly RedeemCode[]): SqlStatement[] {
  const perStatement = 16;
  return Array.from({ length: Math.ceil(codes.length / perStatement) }, (_, index) => {
    const chunk = codes.slice(index * perStatement, (index + 1) * perStatement);
    return {
      sql: `INSERT INTO redeem_codes (shop_id, id, code, present_id, active_at, expires_at, max_use_count)
            VALUES ${chunk.map(() => `(${shop}, ?, ?, ?, ?, ?, ?)`).join(", ")}`,
      params: chunk.flatMap((code) => {
        const row = redeemCodeRow(code);
        return [code.id, row.code, row.present_id, row.active_at, row.expires_at, row.max_use_count];
      }),
    };
  });
}

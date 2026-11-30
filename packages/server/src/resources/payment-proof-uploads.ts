import type { D1DatabaseLike } from "@prism/adapter-d1";
import { PrismDomainError } from "@prism/core";

export const PROOF_UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;
export function purgeProofUploadsStatement(db: D1DatabaseLike, now = new Date()) {
  return db.prepare("DELETE FROM payment_proof_uploads WHERE rowid IN (SELECT rowid FROM payment_proof_uploads WHERE created_at < ? LIMIT 200)")
    .bind(new Date(now.getTime() - PROOF_UPLOAD_TTL_MS).toISOString());
}

export async function uploadPaymentProof(db: D1DatabaseLike, shopId: string, playerId: string, proof: string, now = new Date()) {
  const key = crypto.randomUUID();
  const size = 900_000;
  await db.batch(Array.from({ length: Math.ceil(proof.length / size) }, (_, part) =>
    db.prepare("INSERT INTO payment_proof_uploads(shop_id,player_id,key,part,data,created_at) VALUES (?,?,?,?,?,?)")
      .bind(shopId, playerId, key, part, proof.slice(part * size, (part + 1) * size), now.toISOString())));
  return key;
}

/** Resolve only this player's unexpired uploads, in the submitted order. Keep keys reusable for retries. */
export async function readPaymentProof(db: D1DatabaseLike, shopId: string, playerId: string, key: string, now = new Date()) {
  const rows = await db.prepare("SELECT data FROM payment_proof_uploads WHERE shop_id=? AND player_id=? AND key=? AND created_at>=? ORDER BY part")
    .bind(shopId, playerId, key, new Date(now.getTime() - PROOF_UPLOAD_TTL_MS).toISOString()).all<{ data: string }>();
  if (!rows.results?.length) throw new PrismDomainError("凭证不存在或已过期，请重新上传", "PAYMENT_PROOF_INVALID");
  return rows.results.map(row => row.data).join("");
}

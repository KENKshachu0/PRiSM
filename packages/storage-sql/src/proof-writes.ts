import type { SqlStatement } from "./repositories";

/** D1 holds 2 MB a row, so a screenshot is kept in parts. */
const PROOF_PART_CHARS = 900_000;

/** A purchase's transfer screenshots, in the order uploaded, kept under `orderId`. */
export const proofStatements = (shop: string, orderId: string, proofs: readonly string[]): SqlStatement[] => proofs.flatMap((proof, position) =>
  Array.from({ length: Math.ceil(proof.length / PROOF_PART_CHARS) }, (_, part) => ({
    sql: `INSERT INTO self_service_gift_order_proofs(shop_id,order_id,position,part,data) VALUES (${shop},?,?,?,?)`,
    params: [orderId, position, part, proof.slice(part * PROOF_PART_CHARS, (part + 1) * PROOF_PART_CHARS)],
  })));

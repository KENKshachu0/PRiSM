import { assetHoldingDeleteStatements, assetHoldingUpsertStatements } from "../asset-holding-statements";
import { redeemCodeInserts } from "../catalog-writes";
import { proofStatements } from "../proof-writes";
import type { CustomWrites } from "./types";

export const walletWrites: CustomWrites<"asset" | "proofs" | "redeem_codes"> = {
  asset: {
    statements: (effect, { input, playerId }) => {
      // The column this replaced refused anything but whole stored units.
      const part = effect.changes.find((change) => !Number.isInteger(change.delta));
      if (part) throw new Error(`Asset change of ${part.assetType}/${part.assetCode} is not a whole number of stored units.`);
      return [
        ...assetHoldingUpsertStatements(input, playerId(), effect.holdings.upserts),
        ...assetHoldingDeleteStatements(input.executor, playerId(), effect.holdings.deleteIds),
      ];
    },
  },
  proofs: { statements: ({ orderId, proofs }, { shop }) => proofStatements(shop, orderId, proofs) },
  redeem_codes: {
    statements: ({ codes }, { shop }) => redeemCodeInserts(shop, codes),
    refusals: [{ when: "UNIQUE constraint failed: redeem_codes", code: "REDEEM_CODE_ALREADY_EXISTS", message: "Redeem code already exists." }],
  },
};

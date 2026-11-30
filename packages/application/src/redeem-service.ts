import type {
  AssetDefinitionRepository,
  AssetRepository,
  GrantAssetsResult,
  OperationLockRepository,
  PresentGrant,
  ShopEventStore,
  RedeemRepository,
  RedeemRecord,
} from "@prism/core";
import { assetEffect, assetQuantityToNatural, diffAssetHoldings, PrismDomainError, isActiveInWindow, redeemGift } from "@prism/core";
import { PLAYER_BILLING_LOCK_SCOPE, withOperationLease } from "./operation-lock";
import { assetKey, toAvailableAssetView, type AvailableAssetReader, type AvailableAssetView } from "./available-assets";

export type RedeemServiceDependencies = {
  assets: AssetRepository;
  assetDefinitions?: AssetDefinitionRepository;
  redeems: RedeemRepository;
  events: ShopEventStore;
  operationLocks?: OperationLockRepository;
  availableAssets: AvailableAssetReader;
  now: () => Date;
  id: () => string;
};

export type RedeemCodeInput = {
  playerId: string;
  code: string;
};

export type RedeemCodeResult = GrantAssetsResult & {
  redeemRecord: RedeemRecord;
  availableHoldings: AvailableAssetView[];
  grantedAssets: Array<{
    assetType: string;
    assetCode: string;
    assetName: string;
    quantity: number;
  }>;
};

export type RedeemService = {
  redeemCode(input: RedeemCodeInput): Promise<RedeemCodeResult>;
};

export function createRedeemService(dependencies: RedeemServiceDependencies): RedeemService {
  return {
    async redeemCode(input) {
      // Serialize each redeem code globally before acquiring a per-player lock:
      // the global maxUseCount must never race across different players.
      return withOperationLease({ repository: dependencies.operationLocks, scope: "redeem.code", resourceId: input.code, id: dependencies.id, now: dependencies.now, waitMs: 10_000 }, () =>
      withOperationLease({ repository: dependencies.operationLocks, scope: PLAYER_BILLING_LOCK_SCOPE, resourceId: input.playerId, id: dependencies.id, now: dependencies.now }, async () => {
      const code = await dependencies.redeems.findRedeemCodeByCode(input.code);
      if (!code) {
        throw new PrismDomainError("Redeem code not found.", "REDEEM_CODE_NOT_FOUND");
      }

      const present = await dependencies.redeems.findPresentById(code.presentId);
      if (!present) {
        throw new PrismDomainError("Present not found.", "PRESENT_NOT_FOUND");
      }
      if (present.status === "archived") {
        throw new PrismDomainError("Present has been archived.", "PRESENT_ARCHIVED");
      }
      const now = dependencies.now();
      await assertPresentGrantAssetDefinitionsActive(dependencies, present.grants, now);

      const [existingHoldings, redemptionCounts] = await Promise.all([
        dependencies.assets.listAssetHoldings(input.playerId),
        dependencies.redeems.getRedemptionCounts(code.id, input.playerId, present.id),
      ]);

      const result = redeemGift({
        playerId: input.playerId,
        code,
        present,
        existingHoldings,
        redemptionCounts,
        now,
        idFactory: dependencies.id,
      });

      const available = await dependencies.availableAssets.resolveAvailableHoldings(result.holdings);
      const availableByKey = new Map(
        available.map((asset) => [assetKey(asset.holding.assetType, asset.holding.assetCode), asset]),
      );
      const grantedAssets = result.assetLedgerEntries.flatMap((entry) => {
        if (entry.delta <= 0) return [];
        const asset = availableByKey.get(assetKey(entry.assetType, entry.assetCode));
        if (!asset) return [];
        return [{
          assetType: entry.assetType,
          assetCode: entry.assetCode,
          assetName: asset.definition.name,
          quantity: entry.delta,
        }];
      });

      // The claim is what counts the code as used, so it goes in with what it gave.
      await dependencies.events.commit({
        id: `asset-tx:gift.redeem:${code.id}:${input.playerId}`,
        name: "gift.redeemed",
        playerId: input.playerId,
        occurredAt: result.redeemRecord.redeemedAt,
        payload: {
          presentId: present.id,
          presentName: present.name,
          codeId: code.id,
          code: code.code,
          granted: grantedAssets.map((asset) => ({ name: asset.assetName, quantity: assetQuantityToNatural(asset.assetType, asset.quantity) })),
        },
      }, [
        assetEffect(diffAssetHoldings(existingHoldings, result.holdings), result.assetLedgerEntries),
        { kind: "claim", claim: { playerId: input.playerId, presentId: present.id, codeId: code.id, claimedAt: result.redeemRecord.redeemedAt } },
      ]);

      return {
        ...result,
        availableHoldings: available.map(toAvailableAssetView),
        grantedAssets,
      };
      }));
    },
  };
}

export async function assertPresentGrantAssetDefinitionsActive(
  dependencies: Pick<RedeemServiceDependencies, "assetDefinitions">,
  grants: readonly Pick<PresentGrant, "assetType" | "assetCode" | "activeAt" | "expiresAt">[],
  now: Date,
): Promise<void> {
  if (!dependencies.assetDefinitions) return;

  const definitions = new Map(
    (await dependencies.assetDefinitions.listAll()).map((definition) => [
      assetKey(definition.type, definition.code),
      definition,
    ]),
  );
  for (const grant of grants) {
    if (!isActiveInWindow(grant, now)) continue;
    const definition = definitions.get(assetKey(grant.assetType, grant.assetCode));
    if (!definition) {
      throw new PrismDomainError("Asset definition not found.", "ASSET_DEFINITION_NOT_FOUND");
    }
    if (definition.status === "archived") {
      throw new PrismDomainError("Asset definition has been archived.", "ASSET_DEFINITION_ARCHIVED");
    }
    if (!isActiveInWindow(definition, now)) {
      throw new PrismDomainError("Asset definition is not available.", "ASSET_DEFINITION_NOT_AVAILABLE");
    }
  }
}

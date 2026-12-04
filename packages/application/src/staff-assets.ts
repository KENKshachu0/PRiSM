import type {
  AssetAdjustment,
  AssetDefinitionRepository,
  AssetGrant,
  AssetMergeStrategy,
  AssetRepository,
  OperationLockRepository,
  GrantAssetsResult,
  ShopEventStore,
} from "@prism/core";
import {
  adjustAssets,
  addCents,
  assetEffect,
  centsOf,
  deductCurrency,
  diffAssetHoldings,
  grantAssets,
  isActiveInWindow,
  isPositiveCents,
  isZeroCents,
  negCents,
  yuanOf,
  type Cents,
  PrismDomainError,
} from "@prism/core";
import { PLAYER_BILLING_LOCK_SCOPE, withOperationLease } from "./operation-lock";
import { sumAvailableWalletBalance, type AvailableAssetReader } from "./available-assets";

export type StaffAssetGrantInput = {
  staffId: string;
  playerId: string;
  reason?: string;
  grants: Array<{
    assetType: string;
    assetCode: string;
    amount: number;
    mergeStrategy: AssetMergeStrategy;
    activeAt: Date | null;
    expiresAt: Date | null;
    durationMs?: number;
  }>;
};

export type StaffAssetServiceDependencies = {
  assets: AssetRepository;
  events: ShopEventStore;
  availableAssets: AvailableAssetReader;
  assetDefinitions?: AssetDefinitionRepository;
  operationLocks?: OperationLockRepository;
  id: () => string;
  now: () => Date;
};

export type StaffAssetAdjustmentInput = {
  staffId: string;
  playerId: string;
  adjustments: Array<{
    holdingId?: string;
    assetType: string;
    assetCode: string;
    quantityDelta: number;
    activeAt?: Date | null;
    expiresAt?: Date | null;
    reason: string;
  }>;
};

export type StaffWalletAdjustmentInput = {
  staffId: string;
  playerId: string;
  amount: number;
  /** Optional currency breakdown when adding; positive `amount` without it defaults to `free`. */
  freeAmount?: number;
  paidAmount?: number;
  reason: string;
};

export type StaffWalletAdjustmentResult = GrantAssetsResult & {
  balanceBefore: Cents;
  balanceAfter: Cents;
};

export type StaffAssetService = {
  grantAssets(input: StaffAssetGrantInput): Promise<GrantAssetsResult>;
  adjustAssets(input: StaffAssetAdjustmentInput): Promise<GrantAssetsResult>;
  adjustWallet(input: StaffWalletAdjustmentInput): Promise<StaffWalletAdjustmentResult>;
};

export function createStaffAssetService(dependencies: StaffAssetServiceDependencies): StaffAssetService {
  return {
    async grantAssets(input) {
      return withPlayerAssetLease(dependencies, input.playerId, async () => {
      const now = dependencies.now();
      await assertGrantAssetDefinitionsActive(dependencies, input.grants, now);
      const existingHoldings = await dependencies.assets.listAssetHoldings(input.playerId);
      const reason = input.reason?.trim() || "staff.asset.grant";
      const grants: AssetGrant[] = input.grants.map((grant) => ({
        ...grant,
        reason,
        refId: input.staffId,
      }));
      const result = grantAssets({
        playerId: input.playerId,
        existingHoldings,
        grants,
        idFactory: dependencies.id,
        now,
      });
      // Nothing was granted (a renewal that met a permanent holding): no event, no ledger.
      if (!result.assetLedgerEntries.length) return result;
      const transactionId = assetTransactionId(
        "staff.asset.grant",
        input.staffId,
        input.playerId,
        now,
        dependencies.id(),
      );

      await dependencies.events.commit({
        id: transactionId,
        name: "assets.adjusted",
        playerId: input.playerId,
        staffId: input.staffId,
        occurredAt: now,
        payload: { kind: "grant", ...(input.reason ? { reason: input.reason } : {}) },
      }, [assetEffect(diffAssetHoldings(existingHoldings, result.holdings), result.assetLedgerEntries)]);

      return result;
      });
    },

    async adjustAssets(input) {
      return withPlayerAssetLease(dependencies, input.playerId, async () => {
      const now = dependencies.now();
      const existingHoldings = await dependencies.assets.listAssetHoldings(input.playerId);
      const adjustments: AssetAdjustment[] = input.adjustments.map((adjustment) => ({
        ...adjustment,
        refId: input.staffId,
      }));
      const result = adjustAssets({
        playerId: input.playerId,
        existingHoldings,
        adjustments,
      });
      const transactionId = assetTransactionId(
        "staff.asset.adjust",
        input.staffId,
        input.playerId,
        now,
        dependencies.id(),
      );

      await dependencies.events.commit({
        id: transactionId,
        name: "assets.adjusted",
        playerId: input.playerId,
        staffId: input.staffId,
        occurredAt: now,
        payload: { kind: "adjust" },
      }, [assetEffect(diffAssetHoldings(existingHoldings, result.holdings), result.assetLedgerEntries)]);

      return result;
      });
    },

    async adjustWallet(input) {
      return withPlayerAssetLease(dependencies, input.playerId, async () => {
      if (!Number.isFinite(input.amount)) {
        throw new PrismDomainError("Wallet adjustment amount must be non-zero.", "INVALID_WALLET_ADJUSTMENT_AMOUNT");
      }
      const amount = centsOf(input.amount);
      if (isZeroCents(amount)) {
        throw new PrismDomainError("Wallet adjustment amount must be non-zero.", "INVALID_WALLET_ADJUSTMENT_AMOUNT");
      }
      const explicitGrants = currencyGrantsForAdjustment(input, amount);
      const now = dependencies.now();
      const existingHoldings = await dependencies.assets.listAssetHoldings(input.playerId);
      const currentHoldings = existingHoldings.map((holding) => ({ ...holding }));
      const availableHoldings = await dependencies.availableAssets.resolveAvailableHoldings(currentHoldings, {
        at: now,
        includeHidden: true,
      });
      const balanceBefore = sumAvailableWalletBalance(availableHoldings);
      let result: GrantAssetsResult;
      if (isPositiveCents(amount)) {
        const grantsToApply = (explicitGrants ?? [{ assetCode: "free" as const, amount: input.amount }]).map((grant) => ({
          assetType: "currency",
          assetCode: grant.assetCode,
          amount: grant.amount,
          mergeStrategy: "stack" as const,
          activeAt: null,
          expiresAt: null,
          reason: input.reason,
          refId: input.staffId,
        }));
        await assertGrantAssetDefinitionsActive(dependencies, grantsToApply, now);
        result = grantAssets({
          playerId: input.playerId,
          existingHoldings,
          grants: grantsToApply,
          idFactory: dependencies.id,
          now,
        });
      } else {
        const assetLedgerEntries = deductCurrency(availableHoldings.map((asset) => asset.holding), {
          amount: negCents(amount),
          reason: input.reason,
          refId: input.staffId,
          now,
        });
        result = { holdings: currentHoldings.filter((holding) => holding.quantity > 0), assetLedgerEntries };
      }
      const transactionId = assetTransactionId(
        "staff.wallet.adjust",
        input.staffId,
        input.playerId,
        now,
        dependencies.id(),
      );
      const balanceAfter = addCents(balanceBefore, amount);
      await dependencies.events.commit({
        id: transactionId,
        name: "wallet.adjusted",
        playerId: input.playerId,
        staffId: input.staffId,
        occurredAt: now,
        payload: {
          amount: input.amount,
          reason: input.reason,
          balanceBefore,
          balanceAfter,
          ...(explicitGrants ? { breakdown: Object.fromEntries(explicitGrants.map((grant) => [grant.assetCode, centsOf(grant.amount)])) } : {}),
        },
      }, [assetEffect(diffAssetHoldings(existingHoldings, result.holdings), result.assetLedgerEntries)]);
      return { ...result, balanceBefore, balanceAfter };
      });
    },
  };
}

function currencyGrantsForAdjustment(
  input: StaffWalletAdjustmentInput,
  amountCents: Cents,
): Array<{ assetCode: "free" | "paid"; amount: number }> | null {
  if (input.freeAmount === undefined && input.paidAmount === undefined) return null;
  const freeRaw = input.freeAmount ?? 0;
  const paidRaw = input.paidAmount ?? 0;
  if (!Number.isFinite(freeRaw) || !Number.isFinite(paidRaw) || freeRaw < 0 || paidRaw < 0) {
    throw new PrismDomainError("Wallet adjustment amount must be non-negative.", "INVALID_WALLET_ADJUSTMENT_AMOUNT");
  }
  const freeCents = centsOf(freeRaw);
  const paidCents = centsOf(paidRaw);
  const totalCents = addCents(freeCents, paidCents);
  if (!isPositiveCents(totalCents) || amountCents !== totalCents) {
    throw new PrismDomainError("Wallet adjustment amount must match free and paid totals.", "INVALID_WALLET_ADJUSTMENT_AMOUNT");
  }
  const grants: Array<{ assetCode: "free" | "paid"; amount: number }> = [];
  if (isPositiveCents(freeCents)) grants.push({ assetCode: "free", amount: yuanOf(freeCents) });
  if (isPositiveCents(paidCents)) grants.push({ assetCode: "paid", amount: yuanOf(paidCents) });
  return grants;
}

function withPlayerAssetLease<T>(dependencies: StaffAssetServiceDependencies, playerId: string, action: () => Promise<T>): Promise<T> {
  return withOperationLease({ repository: dependencies.operationLocks, scope: PLAYER_BILLING_LOCK_SCOPE, resourceId: playerId, id: dependencies.id, now: dependencies.now }, action);
}

async function assertGrantAssetDefinitionsActive(
  dependencies: StaffAssetServiceDependencies,
  grants: readonly Pick<AssetGrant, "assetType" | "assetCode">[],
  now: Date,
): Promise<void> {
  if (!dependencies.assetDefinitions) return;

  const definitions = new Map(
    (await dependencies.assetDefinitions.listAll()).map((definition) => [
      `${definition.type}\u0000${definition.code}`,
      definition,
    ]),
  );
  for (const grant of grants) {
    const definition = definitions.get(`${grant.assetType}\u0000${grant.assetCode}`);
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

function assetTransactionId(
  kind: string,
  staffId: string,
  playerId: string,
  now: Date,
  id: string,
): string {
  return `asset-tx:${kind}:${staffId}:${playerId}:${now.toISOString()}:${id}`;
}

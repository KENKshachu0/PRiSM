import { describe, expect, it } from "bun:test";
import { grantAssets, assetQuantityOf, type AssetHolding } from "../src/index";
const now = new Date("2026-12-02T09:00:00Z");
const day = 86400000;
function holding(id: string, expiresAt: Date | null, quantity = 1): AssetHolding {
  return { id, assetType: "pass", assetCode: "monthly", quantity: assetQuantityOf("pass", quantity), activeAt: null, expiresAt };
}
function renew(existingHoldings: AssetHolding[], durationMs = 30 * day) {
  return grantAssets({ playerId: "p", existingHoldings, now, idFactory: () => "new", grants: [{ assetType: "pass", assetCode: "monthly", amount: 1, mergeStrategy: "extend-time", durationMs, activeAt: null, expiresAt: null, reason: "renew", refId: "staff" }] });
}
describe("pass renewal boundaries", () => {
  it("extends the latest valid holding without increasing quantity", () => {
    const earlier = holding("earlier", new Date(now.getTime() + day));
    const later = holding("later", new Date(now.getTime() + 2 * day));
    const result = renew([earlier, later]);
    expect(result.holdings[0]!.expiresAt).toEqual(earlier.expiresAt);
    expect(result.holdings[1]!.expiresAt).toEqual(new Date(now.getTime() + 32 * day));
    expect(result.holdings[1]!.quantity).toBe(later.quantity);
    expect(later.expiresAt).toEqual(new Date(now.getTime() + 2 * day));
  });
  it("renews expired holdings from now", () => {
    expect(renew([holding("expired", new Date(now.getTime() - day))]).holdings[0]!.expiresAt).toEqual(new Date(now.getTime() + 30 * day));
  });
  it("creates a fresh entitlement rather than extending depleted history", () => {
    const result = renew([holding("depleted", null, 0)]);
    expect(result.holdings).toHaveLength(2);
    expect(result.holdings[1]!.id).toBe("new");
    expect(result.holdings[1]!.expiresAt).toEqual(new Date(now.getTime() + 30 * day));
  });
  it("never shortens a permanent entitlement", () => {
    const result = renew([holding("permanent", null), holding("finite", new Date(now.getTime() + day))]);
    expect(result.holdings[0]!.expiresAt).toBeNull();
    expect(result.holdings[1]!.expiresAt).toEqual(new Date(now.getTime() + day));
  });
  it("renews the current pass even when a permanent pass starts later", () => {
    const current = holding("current", new Date(now.getTime() + day));
    const future = { ...holding("future", null), activeAt: new Date(now.getTime() + 60 * day) };
    const result = renew([current, future]);
    expect(result.holdings[0]!.expiresAt).toEqual(new Date(now.getTime() + 31 * day));
    expect(result.holdings[1]).toEqual(future);
    expect(result.assetLedgerEntries).toHaveLength(1);
  });
  it("records nothing for a permanent entitlement, the granted amount for an extension and a new holding", () => {
    expect(renew([holding("permanent", null)]).assetLedgerEntries).toEqual([]);
    expect(renew([holding("finite", new Date(now.getTime() + day))]).assetLedgerEntries)
      .toEqual([{ assetType: "pass", assetCode: "monthly", delta: 1, reason: "renew", refId: "staff" }]);
    expect(renew([]).assetLedgerEntries)
      .toEqual([{ assetType: "pass", assetCode: "monthly", delta: 1, reason: "renew", refId: "staff" }]);
  });
  it("stacks a permanent grant whose dates are absent onto an existing permanent holding", () => {
    const result = grantAssets({
      playerId: "p", existingHoldings: [holding("permanent", null)], now, idFactory: () => "new",
      grants: [{ assetType: "pass", assetCode: "monthly", amount: 1, mergeStrategy: "stack", activeAt: undefined as unknown as null, expiresAt: undefined as unknown as null, reason: "grant", refId: "staff" }],
    });
    expect(result.holdings).toHaveLength(1);
    expect(result.holdings[0]!.quantity).toBe(assetQuantityOf("pass", 2));
  });
  it("rejects invalid and overflowing durations", () => {
    for (const duration of [0, -1, NaN, Infinity, 0.5, Number.MAX_SAFE_INTEGER]) expect(() => renew([], duration)).toThrow();
    expect(() => renew([holding("far", new Date(8640000000000000))], day)).toThrow();
  });
});

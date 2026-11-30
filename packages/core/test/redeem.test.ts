import { centsOf, yuanOf } from "@prism/core";
import { describe, expect, it } from "bun:test";
import {
  formatGeneratedRedeemCode,
  generateRedeemCodeToken,
  normalizeCustomRedeemCode,
  normalizeRedeemCodePrefix,
  PrismDomainError,
  REDEEM_CODE_ALPHABET,
  claimPresent,
  redeemGift,
} from "../src/index";

describe("redeemGift", () => {
  it("applies gift and per-item limits to repository counts as well as history records", () => {
    const redeem = (playerPresentUses: number, oncePerPlayer = false) => redeemGift({
      playerId: "player-1",
      code: { id: "code", code: "PUBLIC", presentId: "gift", activeAt: null, expiresAt: null, maxUseCount: 100 },
      present: { id: "gift", name: "Gift", oncePerPlayer, grants: [
        { assetType: "coupon", assetCode: "welcome", amount: 1, mergeStrategy: "stack", maxPerPlayer: 1, activeAt: null, expiresAt: null },
      ] },
      existingHoldings: [],
      redemptionCounts: { codeUses: 20, playerPresentUses },
      now: new Date("2026-06-07T10:00:00.000Z"),
      idFactory: () => "holding",
    });
    expect(redeem(0).assetLedgerEntries).toHaveLength(1);
    expect(() => redeem(1)).toThrow(expect.objectContaining({ code: "PRESENT_GRANT_LIMIT_REACHED" }) as PrismDomainError);
    expect(() => redeem(1, true)).toThrow(expect.objectContaining({ code: "PRESENT_ONCE_PER_PLAYER_REDEEMED" }) as PrismDomainError);
  });

  it("redeems an active code and grants present assets", () => {
    const result = redeemGift({
      playerId: "player-1",
      code: {
        id: "redeem-1",
        code: "ABC123",
        presentId: "present-1",
        activeAt: null,
        expiresAt: null,
        maxUseCount: 1,
      },
      present: {
        id: "present-1",
        name: "Starter gift",
        oncePerPlayer: false,
        grants: [
          {
            assetType: "currency",
            assetCode: "currency.free",
            amount: 10,
            mergeStrategy: "stack",
            activeAt: null,
            expiresAt: null,
          },
        ],
      },
      existingHoldings: [],
      redeemRecords: [],
      now: new Date("2026-06-07T10:00:00.000Z"),
      idFactory: () => "asset-new",
    });

    expect(result.holdings).toEqual([
      {
        id: "asset-new",
        assetType: "currency",
        assetCode: "currency.free",
        quantity: centsOf(10),
        activeAt: null,
        expiresAt: null,
      },
    ]);
    expect(result.assetLedgerEntries).toEqual([
      {
        assetType: "currency",
        assetCode: "currency.free",
        delta: centsOf(10),
        reason: "gift.redeem",
        refId: "redeem-1",
      },
    ]);
    expect(result.redeemRecord).toEqual({
      playerId: "player-1",
      codeId: "redeem-1",
      presentId: "present-1",
      redeemedAt: new Date("2026-06-07T10:00:00.000Z"),
    });
  });

  it("rejects codes that reached max use count", () => {
    expect(() =>
      redeemGift({
        playerId: "player-2",
        code: {
          id: "redeem-1",
          code: "ABC123",
          presentId: "present-1",
          activeAt: null,
          expiresAt: null,
          maxUseCount: 1,
        },
        present: {
          id: "present-1",
          name: "Starter gift",
          oncePerPlayer: false,
          grants: [],
        },
        existingHoldings: [],
        redeemRecords: [
          {
            playerId: "player-1",
            codeId: "redeem-1",
            presentId: "present-1",
            redeemedAt: new Date("2026-06-07T09:00:00.000Z"),
          },
        ],
        now: new Date("2026-06-07T10:00:00.000Z"),
        idFactory: () => "asset-new",
      }),
    ).toThrow(
      expect.objectContaining({
        name: "PrismDomainError",
        code: "REDEEM_CODE_MAX_USE_REACHED",
      }) as PrismDomainError,
    );
  });

  it("rejects once-per-player presents already redeemed by the player", () => {
    expect(() =>
      redeemGift({
        playerId: "player-1",
        code: {
          id: "redeem-2",
          code: "DEF456",
          presentId: "present-1",
          activeAt: null,
          expiresAt: null,
          maxUseCount: 1,
        },
        present: {
          id: "present-1",
          name: "Starter gift",
          oncePerPlayer: true,
          grants: [],
        },
        existingHoldings: [],
        redeemRecords: [
          {
            playerId: "player-1",
            codeId: "redeem-1",
            presentId: "present-1",
            redeemedAt: new Date("2026-06-07T09:00:00.000Z"),
          },
        ],
        now: new Date("2026-06-07T10:00:00.000Z"),
        idFactory: () => "asset-new",
      }),
    ).toThrow(
      expect.objectContaining({
        name: "PrismDomainError",
        code: "PRESENT_ONCE_PER_PLAYER_REDEEMED",
      }) as PrismDomainError,
    );
  });

  it("rejects inactive or expired codes", () => {
    const baseInput = {
      playerId: "player-1",
      present: {
        id: "present-1",
        name: "Starter gift",
        oncePerPlayer: false,
        grants: [],
      },
      existingHoldings: [],
      redeemRecords: [],
      now: new Date("2026-06-07T10:00:00.000Z"),
      idFactory: () => "asset-new",
    };

    expect(() =>
      redeemGift({
        ...baseInput,
        code: {
          id: "redeem-3",
          code: "FUTURE",
          presentId: "present-1",
          activeAt: new Date("2026-06-07T11:00:00.000Z"),
          expiresAt: null,
          maxUseCount: 1,
        },
      }),
    ).toThrow(
      expect.objectContaining({
        name: "PrismDomainError",
        code: "REDEEM_CODE_NOT_ACTIVE",
      }) as PrismDomainError,
    );

    expect(() =>
      redeemGift({
        ...baseInput,
        code: {
          id: "redeem-4",
          code: "EXPIRED",
          presentId: "present-1",
          activeAt: null,
          expiresAt: new Date("2026-06-07T09:00:00.000Z"),
          maxUseCount: 1,
        },
      }),
    ).toThrow(
      expect.objectContaining({
        name: "PrismDomainError",
        code: "REDEEM_CODE_EXPIRED",
      }) as PrismDomainError,
    );
  });

  it("rejects inactive or expired presents even when the redeem code is usable", () => {
    const baseInput = {
      playerId: "player-1",
      code: {
        id: "redeem-5",
        code: "PRESENT-WINDOW",
        presentId: "present-1",
        activeAt: null,
        expiresAt: null,
        maxUseCount: 1,
      },
      existingHoldings: [],
      redeemRecords: [],
      now: new Date("2026-06-07T10:00:00.000Z"),
      idFactory: () => "asset-new",
    };

    expect(() =>
      redeemGift({
        ...baseInput,
        present: {
          id: "present-1",
          name: "Future gift",
          oncePerPlayer: false,
          activeAt: new Date("2026-06-07T11:00:00.000Z"),
          expiresAt: null,
          grants: [],
        },
      }),
    ).toThrow(
      expect.objectContaining({
        name: "PrismDomainError",
        code: "PRESENT_NOT_ACTIVE",
      }) as PrismDomainError,
    );

    expect(() =>
      redeemGift({
        ...baseInput,
        present: {
          id: "present-1",
          name: "Expired gift",
          oncePerPlayer: false,
          activeAt: null,
          expiresAt: new Date("2026-06-07T09:00:00.000Z"),
          grants: [],
        },
      }),
    ).toThrow(
      expect.objectContaining({
        name: "PrismDomainError",
        code: "PRESENT_EXPIRED",
      }) as PrismDomainError,
    );
  });

  it("redeems the gift but skips present contents outside their effective window", () => {
    const result = redeemGift({
      playerId: "player-1",
      code: {
        id: "redeem-6",
        code: "PARTIAL-GIFT",
        presentId: "present-1",
        activeAt: null,
        expiresAt: null,
        maxUseCount: 1,
      },
      present: {
        id: "present-1",
        name: "Partial gift",
        oncePerPlayer: false,
        activeAt: null,
        expiresAt: null,
        grants: [
          {
            assetType: "coupon",
            assetCode: "expired",
            amount: 1,
            mergeStrategy: "stack",
            activeAt: null,
            expiresAt: new Date("2026-06-07T09:00:00.000Z"),
          },
          {
            assetType: "coupon",
            assetCode: "future",
            amount: 1,
            mergeStrategy: "stack",
            activeAt: new Date("2026-06-07T11:00:00.000Z"),
            expiresAt: null,
          },
          {
            assetType: "currency",
            assetCode: "paid",
            amount: 100,
            mergeStrategy: "stack",
            activeAt: null,
            expiresAt: null,
          },
        ],
      },
      existingHoldings: [],
      redeemRecords: [],
      now: new Date("2026-06-07T10:00:00.000Z"),
      idFactory: () => "asset-new",
    });

    expect(result.holdings).toEqual([
      {
        id: "asset-new",
        assetType: "currency",
        assetCode: "paid",
        quantity: centsOf(100),
        activeAt: null,
        expiresAt: null,
      },
    ]);
    expect(result.assetLedgerEntries).toEqual([
      {
        assetType: "currency",
        assetCode: "paid",
        delta: centsOf(100),
        reason: "gift.redeem",
        refId: "redeem-6",
      },
    ]);
    expect(result.redeemRecord).toMatchObject({
      codeId: "redeem-6",
      presentId: "present-1",
    });
  });

  describe("per-item claim limit (maxPerPlayer)", () => {
    const grant = (assetCode: string, extra: { maxPerPlayer?: number } = {}) => ({
      assetType: "ticket",
      assetCode,
      amount: 1,
      mergeStrategy: "stack" as const,
      activeAt: null,
      expiresAt: null,
      ...extra,
    });
    const redeem = (priorRedemptions: number, grants = [grant("welcome", { maxPerPlayer: 2 }), grant("bonus")]) => {
      let next = 0;
      return redeemGift({
        playerId: "player-1",
        code: {
          id: `redeem-${priorRedemptions + 1}`,
          code: "TOPUP",
          presentId: "present-1",
          activeAt: null,
          expiresAt: null,
          maxUseCount: 10,
        },
        present: { id: "present-1", name: "Top-up pack", oncePerPlayer: false, grants },
        existingHoldings: [],
        redeemRecords: Array.from({ length: priorRedemptions }, (_, i) => ({
          playerId: "player-1",
          codeId: `redeem-${i + 1}`,
          presentId: "present-1",
          redeemedAt: new Date("2026-06-07T09:00:00.000Z"),
        })),
        now: new Date("2026-06-07T10:00:00.000Z"),
        idFactory: () => `asset-${next++}`,
      });
    };

    it("grants a limited item only while the player is under the limit", () => {
      expect(redeem(0).assetLedgerEntries.map((e) => e.assetCode)).toEqual(["welcome", "bonus"]);
      expect(redeem(1).assetLedgerEntries.map((e) => e.assetCode)).toEqual(["welcome", "bonus"]);
      expect(redeem(2).assetLedgerEntries.map((e) => e.assetCode)).toEqual(["bonus"]);
    });

    it("still records the redemption when only unlimited items remain", () => {
      expect(redeem(5).redeemRecord).toMatchObject({ playerId: "player-1", presentId: "present-1" });
    });

    it("rejects when every item has hit its limit", () => {
      expect(() => redeem(1, [grant("welcome", { maxPerPlayer: 1 })])).toThrow(
        expect.objectContaining({ code: "PRESENT_GRANT_LIMIT_REACHED" }) as PrismDomainError,
      );
    });

    it("counts only this player's redemptions of this present", () => {
      const result = redeemGift({
        playerId: "player-2",
        code: { id: "redeem-9", code: "TOPUP", presentId: "present-1", activeAt: null, expiresAt: null, maxUseCount: 10 },
        present: { id: "present-1", name: "Top-up pack", oncePerPlayer: false, grants: [grant("welcome", { maxPerPlayer: 1 })] },
        existingHoldings: [],
        redeemRecords: [
          { playerId: "player-1", codeId: "redeem-1", presentId: "present-1", redeemedAt: new Date("2026-06-07T09:00:00.000Z") },
        ],
        now: new Date("2026-06-07T10:00:00.000Z"),
        idFactory: () => "asset-new",
      });
      expect(result.assetLedgerEntries.map((e) => e.assetCode)).toEqual(["welcome"]);
    });
  });

  describe("redeem code formatting and validation helpers", () => {
    it("generates uppercase grouped CDK tokens without ambiguous characters", () => {
      const token = generateRedeemCodeToken();
      expect(token).toMatch(/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}(?:-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}){2}$/);
      for (const ch of token.replaceAll("-", "")) {
        expect(REDEEM_CODE_ALPHABET.includes(ch)).toBe(true);
      }
    });

    it("normalizes optional prefixes without adding leading hyphens", () => {
      expect(normalizeRedeemCodePrefix("")).toBe("");
      expect(normalizeRedeemCodePrefix("   ")).toBe("");
      expect(normalizeRedeemCodePrefix("---")).toBe("");
      expect(normalizeRedeemCodePrefix(" PRISM-- ")).toBe("PRISM");
      expect(formatGeneratedRedeemCode(undefined, "A2B3-C4D5-E6F7")).toBe("A2B3-C4D5-E6F7");
      expect(formatGeneratedRedeemCode("", "A2B3-C4D5-E6F7")).toBe("A2B3-C4D5-E6F7");
      expect(formatGeneratedRedeemCode("PRISM-", "A2B3-C4D5-E6F7")).toBe("PRISM-A2B3-C4D5-E6F7");
      expect(() => normalizeRedeemCodePrefix("PRISM VIP")).toThrow(
        expect.objectContaining({ code: "INVALID_REDEEM_CODE_PREFIX" }),
      );
      expect(() => normalizeRedeemCodePrefix("A".repeat(25))).toThrow(
        expect.objectContaining({ code: "INVALID_REDEEM_CODE_PREFIX" }),
      );
    });

    it("validates custom redeem codes cleanly", () => {
      expect(normalizeCustomRedeemCode(" WELCOME2026 ")).toBe("WELCOME2026");
      for (const bad of ["", "   ", "HAS SPACE", "X".repeat(65)]) {
        expect(() => normalizeCustomRedeemCode(bad)).toThrow(
          expect.objectContaining({ code: "INVALID_REDEEM_CODE" }),
        );
      }
    });
  });
});

describe("claimPresent", () => {
  const present = { id: "present-1", name: "Gift", status: "active" as const, oncePerPlayer: false, grants: [
    { assetType: "currency", assetCode: "paid", amount: 5, mergeStrategy: "stack" as const, activeAt: null, expiresAt: null },
    { assetType: "item", assetCode: "welcome", amount: 1, mergeStrategy: "stack" as const, activeAt: null, expiresAt: null, maxPerPlayer: 1 },
  ] };
  const claim = (priorClaims: number, oncePerPlayer = false) => claimPresent({
    playerId: "player-1", present: { ...present, oncePerPlayer }, existingHoldings: [], priorClaims,
    source: { reason: "gift.purchase", refId: "order-1" }, now: new Date("2026-06-07T10:00:00.000Z"), idFactory: () => crypto.randomUUID(),
  });

  it("gives a present without a code, for the reason its caller says", () => {
    const result = claim(0);
    expect(result.claim).toEqual({ playerId: "player-1", presentId: "present-1", codeId: null, claimedAt: new Date("2026-06-07T10:00:00.000Z") });
    expect(result.assetLedgerEntries.map((entry) => [entry.assetCode, entry.reason, entry.refId]))
      .toEqual([["paid", "gift.purchase", "order-1"], ["welcome", "gift.purchase", "order-1"]]);
  });

  it("counts earlier claims against each limit, however they came about", () => {
    expect(claim(1).assetLedgerEntries.map((entry) => entry.assetCode)).toEqual(["paid"]);
    expect(() => claim(1, true)).toThrow(expect.objectContaining({ code: "PRESENT_ONCE_PER_PLAYER_REDEEMED" }));
  });
});

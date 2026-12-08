import { centsOf as moneyFixture, centsOfInteger as integerFixture } from "@prism/core";
import { describe, expect, it } from "bun:test";
import {
  AssetDefinition,
  AssetDefinitionRepository,
  AssetHolding,
  AssetLedgerEntry,
  AssetRepository,
  centsOf,
  yuanOf,
} from "@prism/core";
import { createAvailableAssetReader, createStaffAssetService } from "../src/index";
import { MemoryAssetRepository } from "./memory-assets";

class MemoryAssetDefinitionRepository implements AssetDefinitionRepository {
  constructor(private readonly definitions: AssetDefinition[]) {}

  async save(definition: AssetDefinition): Promise<void> {
    const index = this.definitions.findIndex(
      (existing) => existing.type === definition.type && existing.code === definition.code,
    );
    if (index === -1) {
      this.definitions.push(definition);
      return;
    }
    this.definitions[index] = definition;
  }

  async findByCode(type: string, code: string): Promise<AssetDefinition | null> {
    return this.definitions.find((definition) => definition.type === type && definition.code === code) ?? null;
  }

  async listAll(): Promise<AssetDefinition[]> {
    return [...this.definitions];
  }
}

function testAvailableAssets(assets: AssetRepository, now: () => Date) {
  return createAvailableAssetReader({
    assets,
    assetDefinitions: new MemoryAssetDefinitionRepository([
      {
        type: "currency",
        code: "paid",
        name: "付费余额",
        stackable: true,
        status: "active",
        activeAt: null,
        expiresAt: null,
        metadata: null,
      },
      {
        type: "currency",
        code: "free",
        name: "赠送余额",
        stackable: true,
        status: "active",
        activeAt: null,
        expiresAt: null,
        metadata: null,
      },
    ]),
    now,
  });
}

describe("createStaffAssetService", () => {
  it("grants assets to a player and persists holdings plus ledger entries", async () => {
    const assets = new MemoryAssetRepository([
      {
        id: "holding-1",
        assetType: "currency",
        assetCode: "currency.paid",
        quantity: centsOf(100),
        activeAt: null,
        expiresAt: null,
      },
    ]);
    const service = createStaffAssetService({
      events: assets,
      assets,
      availableAssets: testAvailableAssets(assets, () => new Date("2026-06-07T10:00:00.000Z")),
      id: () => "holding-new",
      now: () => new Date("2026-06-07T10:00:00.000Z"),
    });

    const result = await service.grantAssets({
      staffId: "staff-1",
      playerId: "player-1",
      reason: "现场赠送",
      grants: [
        {
          assetType: "currency",
          assetCode: "currency.paid",
          amount: 50,
          mergeStrategy: "stack",
          activeAt: null,
          expiresAt: null,
        },
      ],
    });

    expect(result.holdings).toEqual([
      {
        id: "holding-1",
        assetType: "currency",
        assetCode: "currency.paid",
        quantity: centsOf(150),
        activeAt: null,
        expiresAt: null,
      },
    ]);
    expect(assets.savedHoldings).toEqual([result.holdings]);
    expect(assets.events).toEqual([
      {
        id: "asset-tx:staff.asset.grant:staff-1:player-1:2026-06-07T10:00:00.000Z:holding-new",
        name: "assets.adjusted",
        playerId: "player-1",
        staffId: "staff-1",
        occurredAt: new Date("2026-06-07T10:00:00.000Z"),
        payload: { kind: "grant", reason: "现场赠送" },
      },
    ]);
    expect(assets.ledgerEntries).toEqual([
      {
        assetType: "currency",
        assetCode: "currency.paid",
        delta: centsOf(50),
        reason: "现场赠送",
        refId: "staff-1",
      },
    ]);
  });

  it("commits no event and no ledger entry when a renewal meets a permanent pass", async () => {
    const permanent = {
      id: "pass-1",
      assetType: "pass",
      assetCode: "monthly",
      quantity: integerFixture(1),
      activeAt: null,
      expiresAt: null,
    };
    const assets = new MemoryAssetRepository([permanent]);
    const service = createStaffAssetService({
      events: assets,
      assets,
      availableAssets: testAvailableAssets(assets, () => new Date("2026-12-04T10:00:00.000Z")),
      id: () => "holding-new",
      now: () => new Date("2026-12-04T10:00:00.000Z"),
    });

    const result = await service.grantAssets({
      staffId: "staff-1",
      playerId: "player-1",
      grants: [
        {
          assetType: "pass",
          assetCode: "monthly",
          amount: 1,
          mergeStrategy: "extend-time",
          durationMs: 30 * 86_400_000,
          activeAt: null,
          expiresAt: null,
        },
      ],
    });

    expect(result.holdings).toEqual([permanent]);
    expect(result.assetLedgerEntries).toEqual([]);
    expect(assets.events).toEqual([]);
    expect(assets.ledgerEntries).toEqual([]);
  });

  it("renews a time-limited pass with one event, the same quantity, a later expiry, and the granted amount in its ledger entry", async () => {
    const assets = new MemoryAssetRepository([
      {
        id: "pass-1",
        assetType: "pass",
        assetCode: "monthly",
        quantity: integerFixture(1),
        activeAt: null,
        expiresAt: new Date("2026-12-10T00:00:00.000Z"),
      },
    ]);
    const service = createStaffAssetService({
      events: assets,
      assets,
      availableAssets: testAvailableAssets(assets, () => new Date("2026-12-04T10:00:00.000Z")),
      id: () => "transaction-1",
      now: () => new Date("2026-12-04T10:00:00.000Z"),
    });

    const result = await service.grantAssets({
      staffId: "staff-1",
      playerId: "player-1",
      reason: "续费30天",
      grants: [
        {
          assetType: "pass",
          assetCode: "monthly",
          amount: 1,
          mergeStrategy: "extend-time",
          durationMs: 30 * 86_400_000,
          activeAt: null,
          expiresAt: null,
        },
      ],
    });

    expect(result.holdings).toEqual([
      {
        id: "pass-1",
        assetType: "pass",
        assetCode: "monthly",
        quantity: integerFixture(1),
        activeAt: null,
        expiresAt: new Date("2027-01-09T00:00:00.000Z"),
      },
    ]);
    expect(result.assetLedgerEntries).toEqual([
      { assetType: "pass", assetCode: "monthly", delta: integerFixture(1), reason: "续费30天", refId: "staff-1" },
    ]);
    expect(assets.savedHoldings).toEqual([result.holdings]);
    expect(assets.events).toEqual([
      {
        id: "asset-tx:staff.asset.grant:staff-1:player-1:2026-12-04T10:00:00.000Z:transaction-1",
        name: "assets.adjusted",
        playerId: "player-1",
        staffId: "staff-1",
        occurredAt: new Date("2026-12-04T10:00:00.000Z"),
        payload: { kind: "grant", reason: "续费30天" },
      },
    ]);
    expect(assets.ledgerEntries).toEqual(result.assetLedgerEntries);
  });

  it("adjusts assets for deductions and expiration", async () => {
    const assets = new MemoryAssetRepository([
      {
        id: "holding-1",
        assetType: "currency",
        assetCode: "currency.paid",
        quantity: centsOf(100),
        activeAt: null,
        expiresAt: null,
      },
      {
        id: "pass-1",
        assetType: "pass",
        assetCode: "monthly",
        quantity: integerFixture(1),
        activeAt: new Date("2026-06-01T00:00:00.000Z"),
        expiresAt: new Date("2026-07-01T00:00:00.000Z"),
      },
    ]);
    const service = createStaffAssetService({
      events: assets,
      assets,
      availableAssets: testAvailableAssets(assets, () => new Date("2026-06-07T10:00:00.000Z")),
      id: () => "unused",
      now: () => new Date("2026-06-07T10:00:00.000Z"),
    });

    const result = await service.adjustAssets({
      staffId: "staff-1",
      playerId: "player-1",
      adjustments: [
        {
          assetType: "currency",
          assetCode: "currency.paid",
          quantityDelta: -30,
          activeAt: null,
          expiresAt: null,
          reason: "staff.asset.deduct",
        },
        {
          assetType: "pass",
          assetCode: "monthly",
          quantityDelta: 0,
          activeAt: new Date("2026-06-01T00:00:00.000Z"),
          expiresAt: new Date("2026-06-07T10:00:00.000Z"),
          reason: "staff.asset.expire",
        },
      ],
    });

    expect(result.holdings).toEqual([
      {
        id: "holding-1",
        assetType: "currency",
        assetCode: "currency.paid",
        quantity: centsOf(70),
        activeAt: null,
        expiresAt: null,
      },
      {
        id: "pass-1",
        assetType: "pass",
        assetCode: "monthly",
        quantity: integerFixture(1),
        activeAt: new Date("2026-06-01T00:00:00.000Z"),
        expiresAt: new Date("2026-06-07T10:00:00.000Z"),
      },
    ]);
    expect(assets.savedHoldings).toEqual([result.holdings]);
    expect(assets.events).toEqual([
      {
        id: "asset-tx:staff.asset.adjust:staff-1:player-1:2026-06-07T10:00:00.000Z:unused",
        name: "assets.adjusted",
        playerId: "player-1",
        staffId: "staff-1",
        occurredAt: new Date("2026-06-07T10:00:00.000Z"),
        payload: { kind: "adjust" },
      },
    ]);
    expect(assets.ledgerEntries).toEqual([
      {
        assetType: "currency",
        assetCode: "currency.paid",
        delta: centsOf(-30),
        reason: "staff.asset.deduct",
        refId: "staff-1",
      },
      {
        assetType: "pass",
        assetCode: "monthly",
        delta: integerFixture(0),
        reason: "staff.asset.expire",
        refId: "staff-1",
      },
    ]);
  });

  it("revokes a specific holding by id through staff adjustments", async () => {
    const assets = new MemoryAssetRepository([
      {
        id: "title-1",
        assetType: "title",
        assetCode: "vip",
        quantity: integerFixture(1),
        activeAt: null,
        expiresAt: null,
      },
      {
        id: "title-2",
        assetType: "title",
        assetCode: "vip",
        quantity: integerFixture(1),
        activeAt: null,
        expiresAt: null,
      },
    ]);
    const service = createStaffAssetService({
      events: assets,
      assets,
      availableAssets: testAvailableAssets(assets, () => new Date("2026-06-07T10:00:00.000Z")),
      id: () => "unused",
      now: () => new Date("2026-06-07T10:00:00.000Z"),
    });

    const result = await service.adjustAssets({
      staffId: "staff-1",
      playerId: "player-1",
      adjustments: [
        {
          holdingId: "title-1",
          assetType: "title",
          assetCode: "vip",
          quantityDelta: -1,
          reason: "staff.asset.revoke",
        },
      ],
    });

    expect(result.holdings).toEqual([
      {
        id: "title-2",
        assetType: "title",
        assetCode: "vip",
        quantity: integerFixture(1),
        activeAt: null,
        expiresAt: null,
      },
    ]);
    expect(assets.savedHoldings).toEqual([result.holdings]);
    expect(assets.events).toEqual([
      {
        id: "asset-tx:staff.asset.adjust:staff-1:player-1:2026-06-07T10:00:00.000Z:unused",
        name: "assets.adjusted",
        playerId: "player-1",
        staffId: "staff-1",
        occurredAt: new Date("2026-06-07T10:00:00.000Z"),
        payload: { kind: "adjust" },
      },
    ]);
    expect(assets.ledgerEntries).toEqual([
      {
        assetType: "title",
        assetCode: "vip",
        delta: integerFixture(-1),
        reason: "staff.asset.revoke",
        refId: "staff-1",
      },
    ]);
  });

  it("does not grant archived asset definitions to players", async () => {
    const assets = new MemoryAssetRepository([]);
    const service = createStaffAssetService({
      events: assets,
      assets,
      availableAssets: testAvailableAssets(assets, () => new Date("2026-06-07T10:00:00.000Z")),
      assetDefinitions: new MemoryAssetDefinitionRepository([
        {
          type: "title",
          code: "retired",
          name: "Retired title",
          stackable: false,
          status: "archived",
          metadata: null,
        },
      ]),
      id: () => "unused",
      now: () => new Date("2026-06-07T10:00:00.000Z"),
    });

    await expect(
      service.grantAssets({
        staffId: "staff-1",
        playerId: "player-1",
        grants: [
          {
            assetType: "title",
            assetCode: "retired",
            amount: 1,
            mergeStrategy: "replace",
            activeAt: null,
            expiresAt: null,
          },
        ],
      }),
    ).rejects.toMatchObject({
      code: "ASSET_DEFINITION_ARCHIVED",
    });
    expect(assets.savedHoldings).toEqual([]);
    expect(assets.events).toEqual([]);
  });

  it("adjusts aggregate wallet balances using free before paid", async () => {
    const assets = new MemoryAssetRepository([
      { id: "free", assetType: "currency", assetCode: "free", quantity: centsOf(20), activeAt: null, expiresAt: null },
      { id: "paid", assetType: "currency", assetCode: "paid", quantity: centsOf(40), activeAt: null, expiresAt: null },
    ]);
    const service = createStaffAssetService({
      events: assets,
      assets,
      availableAssets: testAvailableAssets(assets, () => new Date("2026-07-10T00:00:00.000Z")),
      id: () => "new-free",
      now: () => new Date("2026-07-10T00:00:00.000Z"),
    });
    const result = await service.adjustWallet({ staffId: "staff-1", playerId: "player-1", amount: -30, reason: "staff.wallet.deduct" });
    expect(yuanOf(result.balanceBefore)).toBe(60);
    expect(yuanOf(result.balanceAfter)).toBe(30);
    expect(result.assetLedgerEntries).toEqual([
      { assetType: "currency", assetCode: "free", delta: centsOf(-20), reason: "staff.wallet.deduct", refId: "staff-1" },
      { assetType: "currency", assetCode: "paid", delta: centsOf(-10), reason: "staff.wallet.deduct", refId: "staff-1" },
    ]);
  });

  it("gives consecutive staff mutations unique transaction ids at the same instant", async () => {
    const assets = new MemoryAssetRepository([]);
    const ids = ["holding-1", "transaction-1", "holding-2", "transaction-2"];
    const now = () => new Date("2026-07-10T00:00:00.000Z");
    const service = createStaffAssetService({
      events: assets,
      assets,
      availableAssets: testAvailableAssets(assets, now),
      id: () => ids.shift()!,
      now,
    });

    await service.grantAssets({
      staffId: "staff-1",
      playerId: "player-1",
      grants: [{
        assetType: "currency",
        assetCode: "free",
        amount: 1,
        mergeStrategy: "stack",
        activeAt: null,
        expiresAt: null,
      }],
    });
    await service.grantAssets({
      staffId: "staff-1",
      playerId: "player-1",
      grants: [{
        assetType: "title",
        assetCode: "vip",
        amount: 1,
        mergeStrategy: "stack",
        activeAt: null,
        expiresAt: null,
      }],
    });

    expect(assets.events.map((event) => event.id)).toEqual([
      "asset-tx:staff.asset.grant:staff-1:player-1:2026-07-10T00:00:00.000Z:transaction-1",
      "asset-tx:staff.asset.grant:staff-1:player-1:2026-07-10T00:00:00.000Z:transaction-2",
    ]);
  });

  it("adjusts free and paid currency balances atomically when breakdown is specified", async () => {
    const assets = new MemoryAssetRepository([]);
    let seq = 0;
    const service = createStaffAssetService({
      events: assets,
      assets,
      availableAssets: testAvailableAssets(assets, () => new Date("2026-07-10T00:00:00.000Z")),
      assetDefinitions: new MemoryAssetDefinitionRepository([
        { type: "currency", code: "free", name: "赠送", stackable: true, status: "active", metadata: null },
        { type: "currency", code: "paid", name: "猫粮", stackable: true, status: "active", metadata: null },
      ]),
      id: () => `id-${++seq}`,
      now: () => new Date("2026-07-10T00:00:00.000Z"),
    });

    const both = await service.adjustWallet({
      staffId: "staff-1",
      playerId: "player-1",
      amount: 30,
      freeAmount: 10,
      paidAmount: 20,
      reason: "staff.wallet.add",
    });
    expect(yuanOf(both.balanceBefore)).toBe(0);
    expect(yuanOf(both.balanceAfter)).toBe(30);
    expect(both.assetLedgerEntries).toEqual([
      { assetType: "currency", assetCode: "free", delta: centsOf(10), reason: "staff.wallet.add", refId: "staff-1" },
      { assetType: "currency", assetCode: "paid", delta: centsOf(20), reason: "staff.wallet.add", refId: "staff-1" },
    ]);

    const paidOnly = await service.adjustWallet({
      staffId: "staff-1",
      playerId: "player-1",
      amount: 15,
      freeAmount: 0,
      paidAmount: 15,
      reason: "staff.wallet.addx",
    });
    expect(yuanOf(paidOnly.balanceBefore)).toBe(30);
    expect(yuanOf(paidOnly.balanceAfter)).toBe(45);
    expect(paidOnly.assetLedgerEntries).toEqual([
      { assetType: "currency", assetCode: "paid", delta: centsOf(15), reason: "staff.wallet.addx", refId: "staff-1" },
    ]);

    await expect(
      service.adjustWallet({
        staffId: "staff-1",
        playerId: "player-1",
        amount: 10,
        freeAmount: 5,
        paidAmount: 6,
        reason: "mismatch",
      }),
    ).rejects.toMatchObject({ code: "INVALID_WALLET_ADJUSTMENT_AMOUNT" });
  });
});

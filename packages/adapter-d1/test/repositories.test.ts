import { centsOf as moneyFixture, centsOfInteger as integerFixture, assetEffect } from "@prism/core";
import { centsOf, yuanOf } from "@prism/core";
import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { sqliteSchema } from "@prism/storage-sql";
import {
  createD1Repositories,
  type D1BoundStatementLike,
  type D1DatabaseLike,
  type SqlValue,
} from "../src/index";
import { commitTransition, seedCapHistory, seedIdentity, seedPlayer, seedPlayerStatus, seedPricingHistory, seedSession, seedSettlement, seedPricingConfig, seedAssetDefinition, seedPresent, seedRedeemCode } from "@prism/storage-sql/testing";

class InMemoryD1Database implements D1DatabaseLike {
  constructor(private readonly db: Database) {}

  prepare(sql: string) {
    const db = this.db;
    return {
      bind(...values: SqlValue[]) {
        return {
          async first<T = unknown>() {
            return (db.query(sql).get(...values) as T | null) ?? null;
          },
          async all<T = unknown>() {
            return {
              results: db.query(sql).all(...values) as T[],
            };
          },
          async run() {
            db.run(sql, values);
            return {
              success: true,
            };
          },
        };
      },
    };
  }

  async batch(statements: readonly D1BoundStatementLike[]) {
    this.db.run("BEGIN");
    try {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      this.db.run("COMMIT");
      return results;
    } catch (error) {
      this.db.run("ROLLBACK");
      throw error;
    }
  }
}

function createDb() {
  const db = new Database(":memory:");
  db.run("PRAGMA foreign_keys = ON");
  for (const statement of sqliteSchema) db.run(statement);
  db.run(
    "INSERT INTO players (id, display_name, status, created_at) VALUES (?, ?, ?, ?)",
    ["player-1", "Neri", "active", "2026-06-07T09:00:00.000Z"],
  );
  db.run(
    "INSERT INTO asset_definitions (type, code, name, stackable) VALUES (?, ?, ?, ?)",
    ["currency", "currency.paid", "Paid balance", 1],
  );
  return new InMemoryD1Database(db);
}

describe("createD1Repositories", () => {
  it("persists and lists staff users through D1", async () => {
    const repositories = createD1Repositories({
      db: createDb(),
      id: () => "unused",
      now: () => new Date("2026-06-07T10:00:00.000Z"),
    });

    await repositories.system.saveStaffUser({
      id: "staff-1",
      username: "owner",
      displayName: "店主",
      passwordHash: "password-hash",
      passwordSalt: "password-salt",
      role: "owner",
      status: "active",
      createdAt: new Date("2026-06-07T10:00:00.000Z"),
      updatedAt: new Date("2026-06-07T10:00:00.000Z"),
    });
    await repositories.system.saveStaffUser({
      id: "staff-2",
      username: "viewer",
      displayName: "只读人员",
      passwordHash: "password-hash-2",
      passwordSalt: "password-salt-2",
      role: "viewer",
      status: "disabled",
      createdAt: new Date("2026-06-07T10:05:00.000Z"),
      updatedAt: new Date("2026-06-07T10:05:00.000Z"),
    });

    await expect(repositories.system.listStaffUsers()).resolves.toMatchObject([
      {
        id: "staff-1",
        username: "owner",
        displayName: "店主",
        role: "owner",
        status: "active",
      },
      {
        id: "staff-2",
        username: "viewer",
        displayName: "只读人员",
        role: "viewer",
        status: "disabled",
      },
    ]);
  });

  it("persists asset definitions through D1", async () => {
    const repositories = createD1Repositories({
      db: createDb(),
      id: () => "unused",
      now: () => new Date("2026-06-07T10:00:00.000Z"),
    });

    await seedAssetDefinition(repositories, {
      type: "achievement",
      code: "achievement.first-play",
      name: "First play",
      stackable: false,
      status: "active",
      pricingEffectId: null,
      pricingEffect: null,
      activeAt: null,
      expiresAt: null,
      metadata: {
        hidden: false,
      },
    });

    await expect(
      repositories.assetDefinitions.findByCode(
        "achievement",
        "achievement.first-play",
      ),
    ).resolves.toEqual({
      type: "achievement",
      code: "achievement.first-play",
      name: "First play",
      stackable: false,
      status: "active",
      pricingEffectId: null,
      pricingEffect: null,
      activeAt: null,
      expiresAt: null,
      metadata: {
        hidden: false,
      },
    });
  });

  it("persists pricing configs through D1", async () => {
    const repositories = createD1Repositories({
      db: createDb(),
      id: () => "unused",
      now: () => new Date("2026-06-07T10:00:00.000Z"),
    });

    await seedPricingConfig(repositories, {
      id: "pricing-1",
      kind: "time.priority",
      name: "D1 time pricing",
      enabled: true,
      provider: {
        id: "time.d1",
        rules: [
          {
            id: "base",
            label: "Base",
            priority: 0,
            status: "archived",
            timeRange: {
              start: "00:00",
              end: "00:00",
            },
            pricing: {
              unitMinutes: 30,
              unitPrice: 10,
              roundGraceMinutes: 5,
              priceCap: 80,
            },
          },
        ],
      },
      createdAt: new Date("2026-06-07T10:00:00.000Z"),
      updatedAt: new Date("2026-06-07T10:00:00.000Z"),
    });
    await seedPricingConfig(repositories, {
      id: "pricing-2",
      kind: "charge.fixed",
      name: "D1 fixed charge",
      enabled: true,
      status: "active",
      provider: {
        id: "fixed.d1",
        label: "Entry ticket",
        amount: 45,
      },
      createdAt: new Date("2026-06-07T11:00:00.000Z"),
      updatedAt: new Date("2026-06-07T11:00:00.000Z"),
    });

    await expect(repositories.pricingConfigs.listEnabled()).resolves.toEqual([
      {
        id: "pricing-2",
        versionId: expect.any(String), version: 1,
        kind: "charge.fixed",
        name: "D1 fixed charge",
        enabled: true,
        status: "active",
        provider: {
          id: "fixed.d1",
          label: "Entry ticket",
          amount: 45,
        },
        createdAt: new Date("2026-06-07T11:00:00.000Z"),
        updatedAt: new Date("2026-06-07T11:00:00.000Z"),
      },
      {
        id: "pricing-1",
        versionId: expect.any(String), version: 1,
        kind: "time.priority",
        name: "D1 time pricing",
        enabled: true,
        provider: {
          id: "time.d1",
          timeZone: "UTC",
          rules: [
            {
              id: "base",
              label: "Base",
              priority: 0,
              status: "archived",
              timeRange: {
                start: "00:00",
                end: "00:00",
              },
              pricing: {
                unitMinutes: 30,
                unitPrice: 10,
                roundGraceMinutes: 5,
                priceCap: 80,
              },
            },
          ],
        },
        status: "active",
        createdAt: new Date("2026-06-07T10:00:00.000Z"),
        updatedAt: new Date("2026-06-07T10:00:00.000Z"),
      },
    ]);
  });

  it("persists pricing history entries through D1 and sums them by player and rule anchor", async () => {
    const repositories = createD1Repositories({
      db: createDb(),
      id: () => "unused",
      now: () => new Date("2026-06-07T10:00:00.000Z"),
    });

    await seedPricingHistory(repositories, [
      {
        id: "history-1",
        playerId: "player-1",
        pricingConfigId: "pricing-day-night",
        providerId: "time.day-night",
        ruleId: "day",
        ruleAnchorAt: new Date("2026-06-07T01:00:00.000Z"),
        sessionId: "session-1",
        amount: moneyFixture(24),
        createdAt: new Date("2026-06-07T04:00:00.000Z"),
        metadata: null,
      },
      {
        id: "history-2",
        playerId: "player-1",
        pricingConfigId: "pricing-day-night",
        providerId: "time.day-night",
        ruleId: "day",
        ruleAnchorAt: new Date("2026-06-07T01:00:00.000Z"),
        sessionId: "session-2",
        amount: moneyFixture(16),
        createdAt: new Date("2026-06-07T08:00:00.000Z"),
        metadata: null,
      },
    ]);

    await expect(
      repositories.pricingHistory.sumByPlayerAndKeys("player-1", [
        {
          pricingConfigId: "pricing-day-night",
          providerId: "time.day-night",
          ruleId: "day",
          ruleAnchorAt: new Date("2026-06-07T01:00:00.000Z"),
        },
      ]),
    ).resolves.toEqual({
      "pricing-day-night@time.day-night@day@2026-06-07T01:00:00.000Z": moneyFixture(40),
    });
  });

  it("persists pricing cap history entries through D1 and sums them by player and cap anchor", async () => {
    const repositories = createD1Repositories({
      db: createDb(),
      id: () => "unused",
      now: () => new Date("2026-06-07T10:00:00.000Z"),
    });

    await seedCapHistory(repositories, [
      {
        id: "cap-history-1",
        playerId: "player-1",
        capConfigId: "cap-config",
        capRuleId: "day",
        capAnchorAt: new Date("2026-06-07T01:00:00.000Z"),
        includedPricingConfigIds: ["pricing-base"],
        sessionIds: ["session-1"],
        amount: moneyFixture(30),
        createdAt: new Date("2026-06-07T04:00:00.000Z"),
        metadata: null,
      },
      {
        id: "cap-history-2",
        playerId: "player-1",
        capConfigId: "cap-config",
        capRuleId: "day",
        capAnchorAt: new Date("2026-06-07T01:00:00.000Z"),
        includedPricingConfigIds: ["pricing-base", "pricing-discount"],
        sessionIds: ["session-2"],
        amount: moneyFixture(10),
        createdAt: new Date("2026-06-07T08:00:00.000Z"),
        metadata: null,
      },
    ]);

    await expect(
      repositories.pricingCapHistory.sumByPlayerAndKeys("player-1", [
        {
          capConfigId: "cap-config",
          capRuleId: "day",
          capAnchorAt: new Date("2026-06-07T01:00:00.000Z"),
          key: "cap-config@day@2026-06-07T01:00:00.000Z",
        },
      ]),
    ).resolves.toEqual({
      "cap-config@day@2026-06-07T01:00:00.000Z": moneyFixture(40),
    });
  });

  it("persists players and updates player status through D1", async () => {
    const repositories = createD1Repositories({
      db: createDb(),
      id: () => "unused",
      now: () => new Date("2026-06-07T10:00:00.000Z"),
    });

    await seedPlayer(repositories, {
      id: "player-2",
      displayName: "Guest",
      status: "active",
      createdAt: new Date("2026-06-07T10:00:00.000Z"),
    });
    await seedPlayerStatus(repositories, "player-2", "banned");

    await expect(repositories.players.findById("player-2")).resolves.toEqual({
      id: "player-2",
      displayName: "Guest",
      status: "banned",
      createdAt: new Date("2026-06-07T10:00:00.000Z"),
    });
  });

  it("binds external identities to players through D1", async () => {
    const repositories = createD1Repositories({
      db: createDb(),
      id: () => "unused",
      now: () => new Date("2026-06-07T10:00:00.000Z"),
    });

    await seedIdentity(repositories, {
      playerId: "player-1",
      provider: "qq",
      subject: "10001",
      createdAt: new Date("2026-06-07T10:01:00.000Z"),
    });

    await expect(
      repositories.playerIdentities.findPlayerByIdentity("qq", "10001"),
    ).resolves.toEqual({
      id: "player-1",
      displayName: "Neri",
      status: "active",
      createdAt: new Date("2026-06-07T09:00:00.000Z"),
    });
    await expect(
      repositories.playerIdentities.listByPlayerId("player-1"),
    ).resolves.toEqual([
      {
        playerId: "player-1",
        provider: "qq",
        subject: "10001",
        createdAt: new Date("2026-06-07T10:01:00.000Z"),
      },
    ]);
  });

  it("persists the core repositories through the Cloudflare D1 prepared statement API", async () => {
    let nextId = 0;
    const repositories = createD1Repositories({
      db: createDb(),
      id: () => `id-${++nextId}`,
      now: () => new Date("2026-06-07T10:00:00.000Z"),
    });

    await seedSession(repositories, {
      id: "session-1",
      playerId: "player-1",
      startedAt: new Date("2026-06-07T10:00:00.000Z"),
      status: "active",
      pricingConfigIds: ["config-1"],
      paymentStatus: "unpaid",
    });
    await repositories.events.commit({ id: "asset-tx-1", name: "test", playerId: "player-1", occurredAt: new Date("2026-06-07T10:00:00.000Z"), payload: {} },
      [assetEffect({
        upserts: [{
          assetType: "currency",
          assetCode: "currency.paid",
          quantity: centsOf(100),
        }],
        deleteIds: [],
      }, [])]);
    const activeSessions =
      await repositories.sessions.findActiveByPlayerId("player-1");
    expect(activeSessions).toHaveLength(1);
    expect(activeSessions[0]).toMatchObject({
      id: "session-1",
      playerId: "player-1",
      status: "active",
      pricingConfigIds: ["config-1"],
      paymentStatus: "unpaid",
    });
    await expect(
      repositories.assets.listAssetHoldings("player-1"),
    ).resolves.toEqual([
      {
        id: "id-1",
        assetType: "currency",
        assetCode: "currency.paid",
        quantity: centsOf(100),
        activeAt: null,
        expiresAt: null,
      },
    ]);

    await commitTransition(repositories, { create: [], close: [{
      id: "session-1",
      playerId: "player-1",
      startedAt: new Date("2026-06-07T10:00:00.000Z"),
      endedAt: new Date("2026-06-07T11:00:00.000Z"),
      status: "closed",
    }] });
    await seedSettlement(repositories, {
      settlement: {
        sessionId: "session-1",
        subtotal: centsOf(20),
        total: centsOf(15),
        status: "settled",
        settledAt: new Date("2026-06-07T11:00:00.000Z"),
      },
      chargeItems: [
        {
          id: "charge-time",
          source: "time.d1",
          label: "D1 time",
          amount: moneyFixture(20),
        },
      ],
      adjustments: [
        {
          id: "adjustment-coupon",
          source: "coupon.d1",
          label: "D1 coupon",
          amount: moneyFixture(-5),
        },
      ],
    });
    await expect(
      repositories.settlements.findSettlementBySessionId("session-1"),
    ).resolves.toEqual({
      settlement: {
        sessionId: "session-1",
        subtotal: centsOf(20),
        total: centsOf(15),
        status: "settled",
        settledAt: new Date("2026-06-07T11:00:00.000Z"),
      },
      chargeItems: [
        {
          id: "charge-time",
          source: "time.d1",
          label: "D1 time",
          amount: moneyFixture(20),
        },
      ],
      adjustments: [
        {
          id: "adjustment-coupon",
          source: "coupon.d1",
          label: "D1 coupon",
          amount: moneyFixture(-5),
        },
      ],
    });
  });

  it("loads redeem data and records usage through D1", async () => {
    const db = createDb();
    const repositories = createD1Repositories({
      db,
      id: () => "redeem-record-1",
      now: () => new Date("2026-06-07T10:00:00.000Z"),
    });

    await seedPresent(repositories, {
      id: "present-1",
      name: "Top up",
      oncePerPlayer: true,
      grants: [
        {
          assetType: "currency",
          assetCode: "currency.paid",
          amount: 100,
          mergeStrategy: "stack",
          activeAt: null,
          expiresAt: null,
        },
      ],
    });
    await seedRedeemCode(repositories, {
      id: "code-1",
      code: "PRISM-2026",
      presentId: "present-1",
      activeAt: null,
      expiresAt: null,
      maxUseCount: 1,
      usageCount: 0,
    });

    await expect(
      repositories.redeems.findRedeemCodeByCode("PRISM-2026"),
    ).resolves.toEqual({
      id: "code-1",
      code: "PRISM-2026",
      presentId: "present-1",
      activeAt: null,
      expiresAt: null,
      maxUseCount: 1,
      usageCount: 0,
    });
    await expect(repositories.redeems.listRedeemCodes()).resolves.toEqual([
      {
        id: "code-1",
        code: "PRISM-2026",
        presentId: "present-1",
        activeAt: null,
        expiresAt: null,
        maxUseCount: 1,
        usageCount: 0,
      },
    ]);
    await expect(
      repositories.redeems.findRedeemCodeById("code-1"),
    ).resolves.toEqual({
      id: "code-1",
      code: "PRISM-2026",
      presentId: "present-1",
      activeAt: null,
      expiresAt: null,
      maxUseCount: 1,
      usageCount: 0,
    });
    await expect(
      repositories.redeems.findPresentById("present-1"),
    ).resolves.toMatchObject({
      id: "present-1",
      name: "Top up",
      oncePerPlayer: true,
    });

    await repositories.events.commit({ id: "redeemed-1", name: "gift.redeemed", playerId: "player-1", occurredAt: new Date("2026-06-07T10:00:00.000Z"), payload: {} }, [{ kind: "claim", claim: {
      playerId: "player-1",
      codeId: "code-1",
      presentId: "present-1",
      claimedAt: new Date("2026-06-07T10:00:00.000Z"),
    } }]);

    await expect(
      repositories.redeems.countRedeemCodeUses("code-1"),
    ).resolves.toBe(1);
    await expect(repositories.redeems.listRedeemCodes()).resolves.toMatchObject(
      [
        {
          id: "code-1",
          usageCount: 1,
        },
      ],
    );
    await expect(
      repositories.redeems.countPresentClaims("player-1", "present-1"),
    ).resolves.toBe(1);
  });

  it("rolls back a D1 asset batch when a ledger statement fails", async () => {
    const repositories = createD1Repositories({
      db: createDb(),
      id: () => "unused",
      now: () => new Date("2026-06-07T10:00:00.000Z"),
    });

    await expect(repositories.events.commit({ id: "asset-tx-invalid", name: "gift.redeem", playerId: "player-1", occurredAt: new Date("2026-06-07T10:00:00.000Z"), payload: {} },
      [assetEffect({
        upserts: [{
          id: "holding-valid",
          assetType: "currency",
          assetCode: "currency.paid",
          quantity: centsOf(10),
        }, {
          id: "holding-missing",
          assetType: "currency",
          assetCode: "currency.missing",
          quantity: centsOf(10),
        }],
        deleteIds: [],
      }, [{
        assetType: "currency",
        assetCode: "currency.missing",
        delta: centsOf(10),
        reason: "gift.redeem",
        refId: "code-invalid",
      }])])).rejects.toThrow();

    await expect(repositories.assets.listAssetHoldings("player-1")).resolves.toEqual([]);
    await expect(repositories.deviceEvents.listShopEvents!({ limit: 10 })).resolves.toEqual([]);
  });
});

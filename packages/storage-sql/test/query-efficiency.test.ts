import { centsOf as moneyFixture, centsOfInteger as integerFixture, assetEffect } from "@prism/core";
import { centsOf, yuanOf } from "@prism/core";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createSqlReadModels, createSqlRepositories, sqliteSchema, type SqlExecutor, type SqlValue } from "../src";
import { seedPricingHistory, seedSettlement } from "../src/testing";

test("SQL repositories batch repeated reads and writes", async () => {
  const db = new Database(":memory:");
  for (const statement of sqliteSchema) db.run(statement);
  const now = new Date("2026-07-14T00:00:00.000Z");
  db.run("INSERT INTO players (id, status, created_at) VALUES (?, ?, ?)", [
    "player-1", "active", now.toISOString(),
  ]);
  db.run("INSERT INTO sessions (id, player_id, started_at, ended_at, status, payment_status) VALUES (?, ?, ?, ?, ?, ?)", [
    "session-1", "player-1", now.toISOString(), now.toISOString(), "closed", "unpaid",
  ]);

  const statements: string[] = [];
  let id = 0;
  const repositories = createSqlRepositories({
    executor: countingExecutor(sqliteExecutor(db), statements),
    id: () => `generated-${++id}`,
    now: () => now,
  });

  statements.length = 0;
  await repositories.events.commit({ id: "asset-tx-1", name: "test", playerId: "player-1", occurredAt: now, payload: {} },
      [assetEffect({
      upserts: [
        { id: "holding-1", assetType: "currency", assetCode: "paid", quantity: centsOf(10) },
        { id: "holding-2", assetType: "currency", assetCode: "free", quantity: centsOf(5) },
      ],
      deleteIds: [],
    }, [
      { assetType: "currency", assetCode: "paid", delta: centsOf(10), reason: "test", refId: "ref-1" },
      { assetType: "currency", assetCode: "free", delta: centsOf(5), reason: "test", refId: "ref-2" },
    ])]);
  // The event and the holdings it moves; what changed travels inside the event.
  expect(statements).toHaveLength(2);
  expect(statements.some((statement) => statement.includes("DELETE FROM asset_holdings WHERE player_id"))).toBe(false);

  statements.length = 0;
  await seedPricingHistory(repositories, [
    pricingHistoryEntry("history-1", "rule-1", now),
    pricingHistoryEntry("history-2", "rule-2", now),
  ]);
  // The event, its checkout, and both entries in one statement.
  expect(statements).toHaveLength(3);

  statements.length = 0;
  await repositories.pricingHistory.sumByPlayerAndKeys("player-1", [
    { pricingConfigId: "pricing-1", providerId: "provider-1", ruleId: "rule-1", ruleAnchorAt: now },
    { pricingConfigId: "pricing-1", providerId: "provider-1", ruleId: "rule-2", ruleAnchorAt: now },
  ]);
  expect(statements).toHaveLength(1);

  statements.length = 0;
  await seedSettlement(repositories, {
    settlement: { sessionId: "session-1", subtotal: centsOf(10), total: centsOf(8), status: "settled", settledAt: now },
    chargeItems: [
      { id: "charge-1", source: "pricing", label: "Usage", amount: moneyFixture(10) },
      { id: "charge-2", source: "pricing", label: "Fee", amount: moneyFixture(2) },
    ],
    adjustments: [{ id: "adjustment-1", source: "coupon", label: "Coupon", amount: moneyFixture(-4) }],
  });
  // The event and its checkout, then the settlement's rows batched by table.
  expect(statements).toHaveLength(7);

  statements.length = 0;
  const settlement = await repositories.settlements.findSettlementBySessionId("session-1");
  expect(statements).toHaveLength(1);
  expect(settlement?.chargeItems).toHaveLength(2);
  expect(settlement?.adjustments).toHaveLength(1);
});

test("shop_events queries use name and asset-effect partial indexes", async () => {
  const db = new Database(":memory:");
  for (const statement of sqliteSchema) db.run(statement);
  const now = new Date("2026-11-30T07:00:00.000Z");
  const executed: Array<{ sql: string; params: readonly SqlValue[] }> = [];
  const base = sqliteExecutor(db);
  const recording: SqlExecutor = {
    async first(sql, params = []) { executed.push({ sql, params }); return base.first(sql, params); },
    async all(sql, params = []) { executed.push({ sql, params }); return base.all(sql, params); },
    async run(sql, params = []) { executed.push({ sql, params }); return base.run(sql, params); },
    async batch(batch) { return base.batch(batch); },
  };
  const repositories = createSqlRepositories({ executor: recording, id: () => crypto.randomUUID(), now: () => now });
  const readModels = createSqlReadModels({ executor: recording, now: () => now });

  const explain = (entry: { sql: string; params: readonly SqlValue[] }) =>
    db.query<{ detail: string }, SqlValue[]>(`EXPLAIN QUERY PLAN ${entry.sql}`).all(...entry.params).map((row) => row.detail).join("\n");

  executed.length = 0;
  await repositories.deviceEvents.listShopEvents!({
    names: ["gift.purchased", "gift.redeemed", "kiosk.exchanged"],
    limit: 50,
  });
  expect(explain(executed[0]!)).toContain("shop_events_orders");
  expect(explain(executed[0]!)).not.toContain("TEMP B-TREE");

  executed.length = 0;
  await repositories.deviceEvents.listShopEvents!({
    names: ["gift.purchased"],
    limit: 50,
  });
  expect(explain(executed[0]!)).toContain("shop_events_shop_name");
  expect(explain(executed[0]!)).not.toContain("TEMP B-TREE");

  executed.length = 0;
  await readModels.staffQueries.getPlayerAssets!("player-1");
  expect(explain(executed[0]!)).toContain("shop_events_player_asset_effects");

  executed.length = 0;
  await readModels.staffQueries.getReportsSummary!({
    from: new Date("2026-11-01T00:00:00.000Z"),
    to: new Date("2026-12-01T00:00:00.000Z"),
  });
  expect(explain(executed[0]!)).toContain("shop_events_asset_effects");
  expect(explain(executed[0]!)).toContain("shop_events_checkout_marks");
  expect(explain(executed[0]!)).not.toContain("CORRELATED SCALAR SUBQUERY");

  executed.length = 0;
  await readModels.staffQueries.getReportsAnalyticsSource!({
    days: 30,
    startDate: "2026-11-01",
    endDate: "2026-11-30",
    timeZone: "Asia/Shanghai",
  });
  // checkoutRows and sessionRows materialize archive state via shop_events_checkout_marks once,
  // never falling back to a per-checkout correlated scan of shop_events_shop_occurred.
  const checkoutPlan = explain(executed[0]!);
  const sessionPlan = explain(executed[1]!);
  const operationPlan = explain(executed[3]!);
  expect(checkoutPlan).toContain("shop_events_checkout_marks");
  expect(checkoutPlan).not.toContain("CORRELATED SCALAR SUBQUERY");
  expect(sessionPlan).toContain("shop_events_checkout_marks");
  expect(sessionPlan).not.toContain("CORRELATED SCALAR SUBQUERY");
  expect(operationPlan).toContain("shop_events_shop_name");

  executed.length = 0;
  await readModels.staffQueries.listReportCheckouts!({
    from: new Date("2026-11-01T00:00:00.000Z"),
    to: new Date("2026-12-01T00:00:00.000Z"),
    archive: "active",
    limit: 50,
  });
  const listCheckoutsPlan = explain(executed[0]!);
  expect(listCheckoutsPlan).toContain("shop_events_checkout_marks");
  expect(listCheckoutsPlan).not.toContain("CORRELATED SCALAR SUBQUERY");

  executed.length = 0;
  await readModels.staffQueries.listReportSettlements!({
    from: new Date("2026-11-01T00:00:00.000Z"),
    to: new Date("2026-12-01T00:00:00.000Z"),
    limit: 50,
  });
  expect(explain(executed[0]!)).toContain("shop_events_checkout_marks");
  expect(explain(executed[0]!)).not.toContain("CORRELATED SCALAR SUBQUERY");

  executed.length = 0;
  await readModels.staffQueries.listReportPlayers!({
    from: new Date("2026-11-01T00:00:00.000Z"),
    to: new Date("2026-12-01T00:00:00.000Z"),
    limit: 50,
  });
  expect(explain(executed[0]!)).toContain("shop_events_checkout_marks");
  expect(explain(executed[0]!)).not.toContain("CORRELATED SCALAR SUBQUERY");
});

test("staffQueries.listPlayers stays within D1 100-variable bind limit for >100 players", async () => {
  const db = new Database(":memory:");
  for (const statement of sqliteSchema) db.run(statement);
  const now = new Date("2026-12-04T00:00:00.000Z");
  const count = 150;
  for (let i = 1; i <= count; i++) {
    const id = `p_${String(i).padStart(4, "0")}`;
    db.run("INSERT INTO players (id, status, created_at) VALUES (?, ?, ?)", [
      id, "active", now.toISOString(),
    ]);
    db.run(
      "INSERT INTO player_identities (player_id, provider, subject, names_json, created_at) VALUES (?, ?, ?, ?, ?)",
      [id, "qq", `qq_${i}`, JSON.stringify({ default: `Player ${i}` }), now.toISOString()],
    );
  }

  const base = sqliteExecutor(db);
  const assertD1ParamLimit = (params?: readonly SqlValue[]) => {
    if ((params?.length ?? 0) > 100) {
      throw new Error(`D1_ERROR: too many SQL variables (${params?.length})`);
    }
  };
  const d1LimitedExecutor: SqlExecutor = {
    async first(sql, params = []) { assertD1ParamLimit(params); return base.first(sql, params); },
    async all(sql, params = []) { assertD1ParamLimit(params); return base.all(sql, params); },
    async run(sql, params = []) { assertD1ParamLimit(params); return base.run(sql, params); },
    async batch(batch) {
      for (const s of batch) assertD1ParamLimit(s.params);
      return base.batch(batch);
    },
  };

  const readModels = createSqlReadModels({ executor: d1LimitedExecutor, now: () => now });
  const repositories = createSqlRepositories({ executor: d1LimitedExecutor, id: () => crypto.randomUUID(), now: () => now });

  const listed = await readModels.staffQueries.listPlayers();
  expect(listed).toHaveLength(count);
  expect(listed.find((p) => p.id === "p_0150")?.displayName).toBe("Player 150");

  const repoListed = await repositories.players.listPlayers();
  expect(repoListed).toHaveLength(count);
  expect(repoListed.find((p) => p.id === "p_0150")?.displayName).toBe("Player 150");
});

function sqliteExecutor(db: Database): SqlExecutor {
  return {
    async first<T>(sql: string, params: readonly SqlValue[] = []) {
      return (db.query(sql).get(...params) as T | null) ?? null;
    },
    async all<T>(sql: string, params: readonly SqlValue[] = []) {
      return db.query(sql).all(...params) as T[];
    },
    async run(sql: string, params: readonly SqlValue[] = []) {
      db.run(sql, [...params]);
    },
    async batch(statements) {
      db.run("BEGIN");
      try {
        for (const statement of statements) db.run(statement.sql, [...(statement.params ?? [])]);
        db.run("COMMIT");
      } catch (error) {
        db.run("ROLLBACK");
        throw error;
      }
    },
  };
}

function pricingHistoryEntry(id: string, ruleId: string, at: Date) {
  return {
    id,
    playerId: "player-1",
    pricingConfigId: "pricing-1",
    providerId: "provider-1",
    ruleId,
    ruleAnchorAt: at,
    sessionId: "session-1",
    amount: centsOf(1),
    createdAt: at,
    metadata: null,
  };
}

function countingExecutor(base: SqlExecutor, statements: string[]): SqlExecutor {
  return {
    first(sql, params) {
      statements.push(sql);
      return base.first(sql, params);
    },
    all(sql, params) {
      statements.push(sql);
      return base.all(sql, params);
    },
    run(sql, params) {
      statements.push(sql);
      return base.run(sql, params);
    },
    batch(batch) {
      statements.push(...batch.map((statement) => statement.sql));
      return base.batch(batch);
    },
  };
}

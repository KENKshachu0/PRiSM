import { afterEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { splitD1MigrationStatements } from "@prism/storage-sql";
import type { PricingSessionOrchestrator } from "@prism/application";
import type { PricingConfig, Session } from "@prism/core";
import { createD1DatabaseFromSqlite } from "../src/local-server.js";
import { createResourceBilling } from "../src/resources/activation.js";
import { resourceBilledSql, freeShopStatements } from "../src/resources/billed-sql.js";

const databases: Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

function fixture(memberPlan: string | null = "member-plan") {
  const sqlite = new Database(":memory:");
  databases.push(sqlite);
  for (const name of readdirSync(resolve(import.meta.dir, "../../../migrations")).filter(name => name.endsWith(".sql")).sort())
    for (const statement of splitD1MigrationStatements(readFileSync(resolve(import.meta.dir, "../../../migrations", name), "utf8"))) sqlite.run(statement);
  sqlite.run("PRAGMA foreign_keys=OFF");
  const at = new Date("2026-12-02T00:00:00Z");
  const timestamp = at.toISOString();
  sqlite.run("INSERT INTO shops(id,public_id,name,latitude,longitude,radius_meters,created_by) VALUES ('shop','shop-code','Shop',0,0,80,'owner')");
  sqlite.run("INSERT INTO players(shop_id,id,status,created_at) VALUES ('shop','p','active',?)", [timestamp]);
  sqlite.run("INSERT INTO resource_groups(shop_id,id,name,enabled,default_pricing_config_id,identity_pricing_rules_json,created_at,updated_at) VALUES ('shop','default','Default',1,'ordinary',?,?,?)", [JSON.stringify([{ identityGroupIds: ["member"], pricingConfigId: memberPlan }]), timestamp, timestamp]);
  for (const id of ["r", "r2"]) sqlite.run("INSERT INTO machines(id,public_id,shop_id,name,hinata_url_encrypted) VALUES (?,?,'shop',?,'')", [id, id + "-public", id]);
  sqlite.run("INSERT INTO player_identities(shop_id,player_id,provider,subject,created_at) VALUES ('shop','p','qq','10001',?)", [timestamp]);
  sqlite.run("INSERT INTO identity_groups(shop_id,id,name,assets_json,created_at,updated_at) VALUES ('shop','member','Member',?,?,?)", [JSON.stringify([{ type: "pass", code: "month" }]), timestamp, timestamp]);
  sqlite.run("INSERT INTO asset_definitions(shop_id,type,code,name,stackable,status) VALUES ('shop','pass','month','Monthly',1,'active')");
  sqlite.run("INSERT INTO asset_holdings(shop_id,id,player_id,asset_type,asset_code,quantity,active_at,expires_at) VALUES ('shop','card','p','pass','month',1,NULL,NULL)");
  const db = createD1DatabaseFromSqlite(sqlite);
  const active: Session[] = [];
  const configs = ["ordinary", "member-plan"].map(id => ({ id, name: id, kind: "time.priority", enabled: true, status: "active", createdAt: at, updatedAt: at,
    provider: { id, timeZone: "UTC", rules: [{ id: "all", label: "All", priority: 0, timeRange: { start: "00:00", end: "00:00" }, pricing: { unitMinutes: 60, unitPrice: 100, roundGraceMinutes: 0, priceCap: 100000 } }] } })) as PricingConfig[];
  const pricingSessions = {
    async previewActivate(input: { pricingConfigId: string }) { return { revision: "state", changed: true, started: [], stopped: [], kept: [], targetPricingConfigId: input.pricingConfigId }; },
    async activate(input: { pricingConfigId: string; metadata?: Record<string, unknown> }) {
      const session = { id: "session", playerId: "p", startedAt: at, status: "active", pricingConfigId: input.pricingConfigId, metadata: input.metadata } as Session;
      active.push(session);
      return { session, started: [{ planId: input.pricingConfigId }], stopped: [], kept: [], changed: true };
    },
  } as unknown as PricingSessionOrchestrator;
  const billing = createResourceBilling({ db, shopId: "shop", now: () => at, pricingCatalog: async () => configs,
    sessions: { findActiveByPlayerId: async () => active }, pricingSessions,
    withPlayerLock: async (_playerId, action) => action(), startPlaceholder: async () => { throw new Error("Unexpected placeholder"); } });
  return { sqlite, db, billing, active };
}

describe("identity resource billing activation", () => {
  it("selects the member plan for preview and start, pinning its resource group for the active visit", async () => {
    const { billing, sqlite, active } = fixture();
    expect(await billing.planOf("r")).toBe("ordinary");
    const preview = await billing.preview({ resourceId: "r", playerId: "p" });
    expect(preview.pricingConfigId).toBe("member-plan");
    await billing.activate({ resourceId: "r", playerId: "p", expectedRevision: preview.revision });
    expect(active[0]!.metadata).toMatchObject({ resourceId: "r", resourceGroupId: "default", resourcePricingConfigId: "member-plan" });
    sqlite.run("UPDATE asset_holdings SET quantity=0 WHERE id='card'");
    expect(await billing.planOf("r", "p")).toBe("member-plan");
    expect(await billing.planOf("r2", "p")).toBe("member-plan");
    expect(await billing.admits({ resourceId: "r", playerId: "p" })).toBe(true);
    active.splice(0);
    expect(await billing.planOf("r", "p")).toBe("ordinary");
  });

  it("rejects confirmation when membership changed after preview even if session revision stayed unchanged", async () => {
    const { billing, sqlite, active } = fixture();
    const preview = await billing.preview({ resourceId: "r", playerId: "p" });
    sqlite.run("UPDATE asset_holdings SET quantity=0 WHERE id='card'");
    await expect(billing.activate({ resourceId: "r", playerId: "p", expectedRevision: preview.revision }))
      .rejects.toMatchObject({ code: "PRICING_STATE_REVISION_MISMATCH" });
    expect(active).toHaveLength(0);
  });

  it("does not pin an unrelated plan or a resource override as the whole group's plan", async () => {
    const { billing, sqlite, active } = fixture();
    active.push({ id: "required", playerId: "p", pricingConfigId: "unrelated", status: "active", startedAt: new Date(),
      metadata: { resourceId: "r", resourceGroupId: "default", resourcePricingConfigId: "member-plan" } } as Session);
    expect(await billing.planOf("r", "p")).toBe("member-plan");
    sqlite.run("UPDATE machines SET pricing_config_override_id='ordinary' WHERE id='r'");
    active.splice(0);
    await billing.activate({ resourceId: "r", playerId: "p" });
    expect(active[0]!.metadata?.resourceGroupId).toBeUndefined();
    expect(await billing.planOf("r2", "p")).toBe("member-plan");
  });

  it("does not let another group's active ordinary plan bypass member selection", async () => {
    const { billing, sqlite, active } = fixture();
    active.push({ id: "shared", playerId: "p", pricingConfigId: "ordinary", status: "active", startedAt: new Date(),
      metadata: { resourceId: "elsewhere", resourceGroupId: "other", resourcePricingConfigId: "ordinary" } } as Session);
    expect(await billing.planOf("r", "p")).toBe("member-plan");
    expect(await billing.admits({ resourceId: "r", playerId: "p" })).toBe(false);
    active[0] = { ...active[0]!, metadata: { resourceId: "r", resourceGroupId: "default", resourcePricingConfigId: "ordinary" } };
    expect(await billing.planOf("r", "p")).toBe("ordinary");
    sqlite.run("UPDATE resource_groups SET enabled=0");
    await expect(billing.planOf("r", "p")).rejects.toMatchObject({ code: "RESOURCE_GROUP_DISABLED" });
  });

  it("preserves the ordinary price of a legacy session started for this exact resource", async () => {
    const { billing, active } = fixture();
    active.push({ id: "legacy", playerId: "p", pricingConfigId: "ordinary", status: "active", startedAt: new Date(), metadata: { resourceId: "r" } } as Session);
    expect(await billing.planOf("r", "p")).toBe("ordinary");
    expect(await billing.planOf("r2", "p")).toBe("member-plan");
  });

  it("keeps the old plan of a pinned session when its resource moves to another group, and prices new sessions by the new group", async () => {
    const { billing, sqlite, active } = fixture();
    const preview = await billing.preview({ resourceId: "r", playerId: "p" });
    await billing.activate({ resourceId: "r", playerId: "p", expectedRevision: preview.revision });
    expect(active[0]!.metadata).toMatchObject({ resourceId: "r", resourceGroupId: "default", resourcePricingConfigId: "member-plan" });
    sqlite.run("INSERT INTO resource_groups(shop_id,id,name,enabled,default_pricing_config_id,identity_pricing_rules_json,created_at,updated_at) VALUES ('shop','other','Other',1,'ordinary','[]','2026-12-02T00:00:00.000Z','2026-12-02T00:00:00.000Z')");
    sqlite.run("UPDATE machines SET resource_group_id='other' WHERE id='r'");
    // The running visit keeps the plan it started with, even for a fresh confirmation.
    expect(await billing.planOf("r", "p")).toBe("member-plan");
    expect((await billing.preview({ resourceId: "r", playerId: "p" })).pricingConfigId).toBe("member-plan");
    expect(await billing.admits({ resourceId: "r", playerId: "p" })).toBe(true);
    // Once the visit ends, the resource prices by its new group.
    active.splice(0);
    expect(await billing.planOf("r", "p")).toBe("ordinary");
    await billing.activate({ resourceId: "r", playerId: "p" });
    expect(active[0]!.metadata).toMatchObject({ resourceId: "r", resourceGroupId: "other", resourcePricingConfigId: "ordinary" });
  });

  it("supports a free identity rule without requiring confirmation", async () => {
    const { billing } = fixture(null);
    expect(await billing.planOf("r", "p")).toBeNull();
    expect(await billing.admits({ resourceId: "r", playerId: "p" })).toBe(true);
    await expect(billing.preview({ resourceId: "r", playerId: "p" })).rejects.toMatchObject({ code: "RESOURCE_NOT_BILLED" });
  });

  it("does not let a free identity rule cover a disabled player", async () => {
    const { billing, sqlite } = fixture(null);
    expect(await billing.planOf("r", "p")).toBeNull();
    sqlite.run("UPDATE players SET status='disabled' WHERE id='p'");
    expect(await billing.planOf("r", "p")).toBe("ordinary");
  });

  it("does not let a free identity rule cover a player missing the platform identity the shop requires", async () => {
    const { billing, sqlite } = fixture(null);
    sqlite.run("DELETE FROM player_identities WHERE player_id='p'");
    expect(await billing.planOf("r", "p")).toBe("ordinary");
    sqlite.run("INSERT INTO shop_billing_settings(shop_id,identity_binding_required) VALUES ('shop',0)");
    expect(await billing.planOf("r", "p")).toBeNull();
  });

  it("reports potentially billed resources even with a free fallback, and clears rules when making a shop free", async () => {
    const { sqlite, db } = fixture();
    sqlite.run("UPDATE resource_groups SET default_pricing_config_id=NULL");
    expect(sqlite.query(`SELECT ${resourceBilledSql()} AS billed FROM machines m WHERE id='r'`).get()).toEqual({ billed: 1 });
    await db.batch(freeShopStatements(db, "shop"));
    expect(sqlite.query(`SELECT ${resourceBilledSql()} AS billed FROM machines m WHERE id='r'`).get()).toEqual({ billed: 0 });
  });
});

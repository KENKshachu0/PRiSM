import { beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { splitD1MigrationStatements } from "@prism/storage-sql";
import { createApp } from "../src/app.js";
import { createD1DatabaseFromSqlite } from "../src/local-server.js";
import { clearShopDependenciesCache } from "../src/middleware/tenant.js";
import { sha256 } from "../src/crypto.js";
import type { Env } from "../src/bindings.js";

async function fixture() {
  const sqlite = new Database(":memory:");
  sqlite.run("PRAGMA foreign_keys=OFF");
  const now = new Date().toISOString();
  const migrations = resolve(import.meta.dir, "../../../migrations");
  for (const name of readdirSync(migrations).filter((file) => file.endsWith(".sql")).sort())
    for (const sql of splitD1MigrationStatements(readFileSync(resolve(migrations, name), "utf8"))) sqlite.run(sql);
  for (const user of ["owner", "viewer"]) {
    sqlite.run("INSERT INTO users(id,role,created_at,updated_at) VALUES (?,'user',?,?)", [user, now, now]);
    sqlite.run("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES (?,?,?,?)",
      [user, user, await sha256(user), new Date(Date.now() + 86400000).toISOString()]);
  }
  sqlite.run("INSERT INTO shops(id,public_id,name,latitude,longitude,radius_meters,created_by) VALUES ('shop','shop-code','Arcade',0,0,80,'owner'),('other','other-code','Other',0,0,80,'owner')");
  sqlite.run(`INSERT INTO shop_members(shop_id,user_id,role,permissions_json) VALUES ('shop','owner','owner','[]'),('shop','viewer','staff','["resources.read"]')`);
  sqlite.run("INSERT INTO asset_definitions(shop_id,type,code,name,stackable,status) VALUES ('shop','currency','paid','Balance',1,'active')");
  for (const [shop, id] of [["shop", "monthly"], ["shop", "annual"], ["shop", "staff"], ["other", "foreign-group"]])
    sqlite.run("INSERT INTO identity_groups(shop_id,id,name,assets_json,created_at,updated_at) VALUES (?,?,?,'[]',?,?)", [shop!, id!, id!, now, now]);
  for (const [shop, id, status] of [["shop", "standard", "active"], ["shop", "member", "active"], ["shop", "archived", "archived"], ["other", "foreign-plan", "active"]]) {
    const provider = { id, timeZone: "UTC", rules: [{ id: `${id}-rule`, label: "All day", priority: 0, timeRange: { start: "00:00", end: "00:00" }, pricing: { unitMinutes: 60, unitPrice: 1200, roundGraceMinutes: 15, priceCap: 6900 } }] };
    sqlite.run("INSERT INTO pricing_configs(shop_id,id,kind,name,enabled,status,provider_json,created_at,updated_at) VALUES (?,?,'time.priority',?,1,?,?,?,?)", [shop!, id!, id!, status!, JSON.stringify(provider), now, now]);
  }
  const env = { DB: createD1DatabaseFromSqlite(sqlite), SESSION_SECRET: "test-secret", URL_ENCRYPTION_KEY: "test-key" } as unknown as Env;
  const app = createApp();
  const call = async (method: string, path: string, body?: unknown, token = "owner") => {
    const response = await app.fetch(new Request(`https://prism.test/api/v1/merchant${path}`, {
      method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), env);
    const json = await response.json() as any;
    return { status: response.status, body: json.data ?? json };
  };
  return { sqlite, call };
}

describe("merchant resource group identity pricing API", () => {
  beforeEach(clearShopDependenciesCache);

  it("round-trips ordered ANY rules, explicit free, omission preservation, and explicit clearing", async () => {
    const { sqlite, call } = await fixture();
    try {
      const rules = [{ identityGroupIds: ["staff"], pricingConfigId: null }, { identityGroupIds: ["monthly", "annual"], pricingConfigId: "member" }];
      const created = await call("POST", "/resource-groups", { shopId: "shop", name: "Arcade", defaultPricingConfigId: "standard", identityPricingRules: rules });
      expect(created.status).toBe(201);
      expect(created.body.resourceGroup.identityPricingRules).toEqual(rules);
      const id = created.body.resourceGroup.id;
      const renamed = await call("PATCH", `/resource-groups/${id}`, { shopId: "shop", name: "Renamed" });
      expect(renamed.status).toBe(200);
      expect(renamed.body.resourceGroup.identityPricingRules).toEqual(rules);
      expect(renamed.body.resourceGroup.defaultPricingConfigId).toBe("standard");
      const reversed = [...rules].reverse();
      const updated = await call("PATCH", `/resource-groups/${id}`, { shopId: "shop", identityPricingRules: reversed });
      expect(updated.status).toBe(200);
      expect(updated.body.resourceGroup.identityPricingRules).toEqual(reversed);
      const cleared = await call("PATCH", `/resource-groups/${id}`, { shopId: "shop", identityPricingRules: [] });
      expect(cleared.status).toBe(200);
      expect(cleared.body.resourceGroup.identityPricingRules).toEqual([]);
      const legacy = await call("POST", "/resource-groups", { shopId: "shop", name: "Legacy", defaultPricingConfigId: null });
      expect(legacy.status).toBe(201);
      expect(legacy.body.resourceGroup.identityPricingRules).toEqual([]);
    } finally { sqlite.close(); }
  });

  for (const [label, rule] of [
    ["empty identity selection", { identityGroupIds: [], pricingConfigId: null }],
    ["unknown identity", { identityGroupIds: ["missing"], pricingConfigId: null }],
    ["cross-shop identity", { identityGroupIds: ["foreign-group"], pricingConfigId: null }],
    ["duplicate identity", { identityGroupIds: ["monthly", "monthly"], pricingConfigId: null }],
    ["unknown plan", { identityGroupIds: ["monthly"], pricingConfigId: "missing" }],
    ["cross-shop plan", { identityGroupIds: ["monthly"], pricingConfigId: "foreign-plan" }],
    ["archived plan", { identityGroupIds: ["monthly"], pricingConfigId: "archived" }],
  ] as const) it(`rejects ${label} on create and update`, async () => {
    const { sqlite, call } = await fixture();
    try {
      const created = await call("POST", "/resource-groups", { shopId: "shop", name: "Existing" });
      expect(created.status).toBe(201);
      for (const [method, path] of [["POST", "/resource-groups"], ["PATCH", `/resource-groups/${created.body.resourceGroup.id}`]]) {
        const result = await call(method!, path!, { shopId: "shop", name: "Invalid", identityPricingRules: [rule] });
        expect(result.status).toBeGreaterThanOrEqual(400);
        expect(result.status).toBeLessThan(500);
      }
      const listed = await call("GET", "/resource-groups?shopId=shop");
      expect(listed.body.resourceGroups.find((group: any) => group.id === created.body.resourceGroup.id).identityPricingRules).toEqual([]);
    } finally { sqlite.close(); }
  });

  it("refuses resource-read-only members without changing persisted rules", async () => {
    const { sqlite, call } = await fixture();
    try {
      const created = await call("POST", "/resource-groups", { shopId: "shop", name: "Arcade" });
      const input = { shopId: "shop", name: "Forbidden", identityPricingRules: [{ identityGroupIds: ["monthly"], pricingConfigId: "member" }] };
      expect((await call("POST", "/resource-groups", input, "viewer")).status).toBe(403);
      expect((await call("PATCH", `/resource-groups/${created.body.resourceGroup.id}`, input, "viewer")).status).toBe(403);
      const listed = await call("GET", "/resource-groups?shopId=shop", undefined, "viewer");
      expect(listed.status).toBe(200);
      expect(listed.body.resourceGroups.find((group: any) => group.id === created.body.resourceGroup.id).identityPricingRules).toEqual([]);
    } finally { sqlite.close(); }
  });
});

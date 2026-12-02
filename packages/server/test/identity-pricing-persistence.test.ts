import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { splitD1MigrationStatements } from "@prism/storage-sql";
import { createD1DatabaseFromSqlite } from "../src/local-server.js";
import { findResourceGroup, listResourceGroups, resourcePlanUsers, unstoredDefaultGroup } from "../src/resources/repository.js";
import { resourcesUsingIdentityGroup } from "../src/resources/identity-groups.js";
import { readCurrentBindings, pendingPlanUsers } from "../src/pricing-changes.js";
import { importColumns, validateRows } from "../src/routes/shops/data/shop-data-v2-format.js";

function fixture() {
  const sqlite = new Database(":memory:");
  const migrations = resolve(import.meta.dir, "../../../migrations");
  for (const name of readdirSync(migrations).filter((name) => name.endsWith(".sql")).sort())
    for (const sql of splitD1MigrationStatements(readFileSync(resolve(migrations, name), "utf8"))) sqlite.run(sql);
  sqlite.run("PRAGMA foreign_keys=OFF");
  const rules = [{ identityGroupIds: ["member", "staff"], pricingConfigId: "discount" }, { identityGroupIds: ["free"], pricingConfigId: null }];
  sqlite.run("INSERT INTO resource_groups(shop_id,id,name,enabled,default_pricing_config_id,identity_pricing_rules_json,created_at,updated_at) VALUES ('s','g','街机',1,'normal',?,'2026-12-02','2026-12-02')", [JSON.stringify(rules)]);
  return { sqlite, db: createD1DatabaseFromSqlite(sqlite), rules };
}

describe("resource-group identity pricing persistence", () => {
  it("reads ordered rules and gives the implicit default an empty list", async () => {
    const { db, rules } = fixture();
    expect((await findResourceGroup(db, "s", "g"))?.identityPricingRules).toEqual(rules);
    expect((await listResourceGroups(db, "s"))[0]?.identityPricingRules).toEqual([]);
    expect(unstoredDefaultGroup("s").identityPricingRules).toEqual([]);
  });

  it("protects plans and identity groups referenced by rules", async () => {
    const { db } = fixture();
    expect(await resourcePlanUsers(db, "s", "discount")).toEqual(['资源组「街机」']);
    expect(await resourcesUsingIdentityGroup(db, "s", "member")).toEqual(['资源组「街机」的身份计费规则']);
    expect(await resourcesUsingIdentityGroup(db, "s", "unknown")).toEqual([]);
  });

  it("includes rules in price-list snapshots and pending plan reference checks", async () => {
    const { db, sqlite, rules } = fixture();
    expect((await readCurrentBindings(db, "s")).groupIdentityPricingRules).toEqual({ g: rules });
    sqlite.run("INSERT INTO pricing_changes(shop_id,id,status,source,effective_at,target_json,created_at,updated_at) VALUES ('s','change','pending','schedule','2027-01-01T00:00:00Z',?,'2026-12-02','2026-12-02')", [JSON.stringify({ configs: [], bindings: { groups: {}, resources: {}, tables: {}, groupIdentityPricingRules: { g: rules } } })]);
    expect(await pendingPlanUsers(db, "s", "discount", "UTC")).toHaveLength(1);
  });

  it("exports v14 rules while old backup columns leave the new column at its default", () => {
    expect(importColumns("resource_groups", 13)).not.toContain("identity_pricing_rules_json");
    expect(importColumns("resource_groups", 14)).toContain("identity_pricing_rules_json");
    const row = { id: "g", name: "街机", enabled: 1, default_pricing_config_id: null, created_at: "2026-12-02T00:00:00Z", updated_at: "2026-12-02T00:00:00Z" };
    expect(validateRows("resource_groups", [row], 13)).toEqual([]);
    expect(validateRows("resource_groups", [{ ...row, identity_pricing_rules_json: '[{"identityGroupIds":["free"],"pricingConfigId":null}]' }], 14)).toEqual([]);
    expect(validateRows("resource_groups", [{ ...row, identity_pricing_rules_json: '[{"identityGroupIds":1}]' }], 14)).not.toEqual([]);
  });
});

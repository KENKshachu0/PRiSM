import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { createLiveBillingCalculator, hydrateLiveBillingSnapshot } from "@prism/application";
import { centsOf } from "@prism/core";
import { activityBill } from "../src/durable-objects/live-activity-billing.js";
import { splitD1MigrationStatements } from "@prism/storage-sql";
import { createApp } from "../src/app.js";
import { createD1DatabaseFromSqlite } from "../src/local-server.js";
import { clearShopDependenciesCache } from "../src/middleware/tenant.js";
import { sha256 } from "../src/crypto.js";
import { mintResourceTicket } from "../src/routes/platform/resource-ticket.js";
import type { Env } from "../src/bindings.js";

const NOW = new Date().toISOString();
const PLAYER = "player-token";
const OWNER = "owner-token";

function plan(sqlite: Database, id: string, relations?: { requires?: string[]; conflicts?: string[] }) {
  sqlite.run(
    `INSERT INTO pricing_configs(shop_id,id,kind,name,enabled,status,provider_json,created_at,updated_at)
     VALUES ('shop',?,'time.priority',?,1,'active',?,?,?)`,
    [id, id, JSON.stringify({
      id, timeZone: "UTC",
      rules: [{ id: `${id}-rule`, label: "全天", priority: 0, timeRange: { start: "00:00", end: "00:00" },
        pricing: { unitMinutes: 60, unitPrice: 100, roundGraceMinutes: 0, priceCap: 100000 } }],
      ...(relations ? { relations: { requires: relations.requires ?? [], conflicts: relations.conflicts ?? [] } } : {}),
    }), NOW, NOW],
  );
}

function dailyCap(sqlite: Database, cents: number, id = "daily") {
  sqlite.run(
    `INSERT INTO pricing_configs(shop_id,id,kind,name,enabled,status,provider_json,created_at,updated_at)
     VALUES ('shop',?,'time.cap','每日封顶',1,'active',?,?,?)`,
    [id, JSON.stringify({ id, timeZone: "UTC", includedPricingConfigIds: ["base", "play"],
      rules: [{ id: "day", label: "每日", priority: 0, timeRange: { start: "00:00", end: "00:00" }, priceCap: cents }] }), NOW, NOW],
  );
}

async function fixture() {
  const sqlite = new Database(":memory:");
  sqlite.run("PRAGMA foreign_keys=OFF");
  const migrations = resolve(import.meta.dir, "../../../migrations");
  for (const name of readdirSync(migrations).filter((file) => file.endsWith(".sql")).sort())
    for (const sql of splitD1MigrationStatements(readFileSync(resolve(migrations, name), "utf8"))) sqlite.run(sql);

  for (const [user, token] of [["player-user", PLAYER], ["owner-user", OWNER]] as const) {
    sqlite.run("INSERT INTO users(id,role,created_at,updated_at) VALUES (?,'user',?,?)", [user, NOW, NOW]);
    sqlite.run("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES (?,?,?,?)",
      [`auth-${user}`, user, await sha256(token), new Date(Date.now() + 86_400_000).toISOString()]);
  }
  sqlite.run("INSERT INTO shops(id,public_id,name,latitude,longitude,radius_meters,created_by) VALUES ('shop','shop-code','Arcade',0,0,80,'owner-user')");
  sqlite.run("INSERT INTO shop_members(id,shop_id,user_id,role) VALUES ('m1','shop','owner-user','owner')");
  sqlite.run(`INSERT INTO shop_billing_settings(shop_id,auto_register,identity_binding_required)
    VALUES ('shop',1,0)`);
  // Every resource without a group of its own bills through the default group.
  sqlite.run("INSERT INTO resource_groups(shop_id,id,name,enabled,default_pricing_config_id,created_at,updated_at) VALUES ('shop','default','默认资源组',1,'base',?,?)", [NOW, NOW]);
  sqlite.run("INSERT INTO asset_definitions(shop_id,type,code,name,stackable,status) VALUES ('shop','currency','paid','余额',1,'active')");
  sqlite.run("INSERT INTO players(shop_id,id,status,created_at) VALUES ('shop','p1','active',?)", [NOW]);
  sqlite.run("INSERT INTO player_identities (shop_id, subject, player_id, created_at, provider) VALUES ('shop','player-user','p1',?, 'web-account')", [NOW]);

  // The design's game area and rest area: both stack on base play and exclude each other.
  plan(sqlite, "base");
  plan(sqlite, "play", { requires: ["base"], conflicts: ["rest"] });
  plan(sqlite, "rest", { requires: ["base"] });
  plan(sqlite, "special", { requires: ["base"] });

  const resource = (id: string, group: string | null, override: string | null = null) =>
    sqlite.run(
      "INSERT INTO machines(id,public_id,shop_id,name,hinata_url_encrypted,resource_group_id,pricing_config_override_id) VALUES (?,?,'shop',?,'',?,?)",
      [id, id, id, group, override],
    );
  const group = (id: string, planId: string | null) =>
    sqlite.run("INSERT INTO resource_groups(shop_id,id,name,default_pricing_config_id,created_at,updated_at) VALUES ('shop',?,?,?,?,?)",
      [id, id, planId, NOW, NOW]);
  group("game", "play");
  group("rest-area", "rest");
  group("unpriced", null);
  resource("cabinet", "game");
  resource("rest-entrance", "rest-area");
  resource("special-cabinet", "game", "special");
  resource("front-desk", null);
  resource("loose", "unpriced");

  const env = { DB: createD1DatabaseFromSqlite(sqlite), SESSION_SECRET: "session-secret", URL_ENCRYPTION_KEY: "unit-test-key" } as unknown as Env;
  const app = createApp();
  const call = async (method: string, path: string, token: string, body?: unknown) => {
    const response = await app.fetch(new Request(`https://prism.test${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), env);
    const json = await response.json() as any;
    return { status: response.status, body: json?.data ?? json };
  };
  const scan = async (publicId: string) => {
    const { ticket } = await mintResourceTicket(env.SESSION_SECRET, "shop-code", publicId);
    const bootstrap = await call("GET", `/api/v1/devices/session/bootstrap?ticket=${encodeURIComponent(ticket)}`, PLAYER);
    const confirm = (extra: Record<string, unknown> = {}) =>
      call("POST", "/api/v1/shops/shop-code/player/session/start", PLAYER, { ticket, consent: true, operationId: crypto.randomUUID(), ...extra });
    return { state: bootstrap.body.state, machine: bootstrap.body.machine, confirm, ticket };
  };
  const active = () => (sqlite.query(
    "SELECT json_extract(pricing_config_ids_json,'$[0]') AS plan, started_at AS startedAt FROM sessions WHERE status='active' ORDER BY plan",
  ).all() as { plan: string; startedAt: string }[]);
  return { sqlite, call, scan, active, app, env };
}

describe("resource deletion", () => {
  beforeEach(() => clearShopDependenciesCache());

  it("deletes a newly added resource and refuses a user outside the shop", async () => {
    const { sqlite, call } = await fixture();
    try {
      sqlite.run("PRAGMA foreign_keys=ON");
      const created = await call("POST", "/api/v1/merchant/machines", OWNER, { shopId: "shop", name: "临时资源" });
      expect(created.status).toBe(201);
      const id = created.body.machine.id;
      expect((await call("DELETE", `/api/v1/merchant/machines/${id}`, PLAYER)).status).toBe(403);
      expect((await call("DELETE", `/api/v1/merchant/machines/${id}`, OWNER)).status).toBe(200);
      expect(sqlite.query("SELECT id FROM machines WHERE id=?").get(id)).toBeNull();
      expect(sqlite.query("SELECT id FROM machines WHERE id='cabinet'").get()).not.toBeNull();
    } finally { sqlite.close(); }
  });

  for (const source of ["occupancy", "seat"]) it(`preserves a resource with ${source} records`, async () => {
    const { sqlite, call } = await fixture();
    try {
      sqlite.run("PRAGMA foreign_keys=ON");
      if (source === "occupancy") sqlite.run(
        "INSERT INTO resource_occupancies(shop_id,id,resource_id,player_id,source,started_at,last_seen_at,ended_at) VALUES ('shop','stay','cabinet','p1','hinata_io',?,?,?)", [NOW, NOW, NOW]);
      else sqlite.run("INSERT INTO table_seats(shop_id,player_id,machine_id,session_id,joined_at) VALUES ('shop','p1','cabinet','seat-session',?)", [NOW]);
      const result = await call("DELETE", "/api/v1/merchant/machines/cabinet", OWNER);
      expect(result.status).toBe(409);
      expect(result.body.error.code).toBe("MACHINE_HAS_HISTORY");
      expect(sqlite.query("SELECT id FROM machines WHERE id='cabinet'").get()).not.toBeNull();
    } finally { sqlite.close(); }
  });

  it("revokes a deleted Bot's credential and refreshes connected clients", async () => {
    const { sqlite, call, app, env } = await fixture();
    try {
      sqlite.run("PRAGMA foreign_keys=ON");
      const created = await call("POST", "/api/v1/merchant/machines", OWNER, { shopId: "shop", name: "临时 Bot", bot: {} });
      expect(created.status).toBe(201);
      const id = created.body.machine.id;
      const { tokenId } = sqlite.query("SELECT json_extract(config_json,'$.tokenId') AS tokenId FROM device_capabilities WHERE device_id=? AND capability='bot'").get(id) as { tokenId: string };
      const refreshed: string[] = [], tasks: Promise<unknown>[] = [];
      env.SHOP_HUB = { getByName: () => ({
        async botsChanged() { refreshed.push("bots"); },
        async refresh(shopId: string) { refreshed.push(shopId); },
      }) } as any;
      const response = await app.fetch(new Request(`https://prism.test/api/v1/merchant/machines/${id}`, {
        method: "DELETE", headers: { authorization: `Bearer ${OWNER}` },
      }), env, { waitUntil(task: Promise<unknown>) { tasks.push(task); }, passThroughOnException() {} } as any);
      await Promise.all(tasks);
      expect(response.status).toBe(200);
      expect(sqlite.query("SELECT status FROM api_tokens WHERE shop_id='shop' AND id=?").get(tokenId)).toEqual({ status: "revoked" });
      expect(sqlite.query("SELECT 1 FROM device_capabilities WHERE device_id=?").get(id)).toBeNull();
      expect(refreshed).toContain("bots");
      expect(refreshed).toContain("shop");
    } finally { sqlite.close(); }
  });
});

describe("scanning a resource", () => {
  beforeEach(() => clearShopDependenciesCache());
  afterEach(() => clearShopDependenciesCache());

  it("bills through the group's plan, previews first and starts nothing on read", async () => {
    const { scan, active } = await fixture();
    const { state, confirm } = await scan("cabinet");

    expect(state.gate).toBe("entry");
    expect(state.billing.preview).toMatchObject({ pricingConfigId: "play", changed: true });
    expect(state.billing.preview.started.map((item: { planId: string }) => item.planId)).toEqual(["base", "play"]);
    expect(active()).toEqual([]);

    const confirmed = await confirm({ expectedRevision: state.billing.preview.revision });
    expect(confirmed.status).toBe(200);
    expect(active().map((s) => s.plan)).toEqual(["base", "play"]);
    expect((await scan("cabinet")).state.gate).toBe("ready");
  });

  it("rejects a changed ordinary dependency even when the selected tier is unchanged", async () => {
    const { sqlite, scan, active } = await fixture();
    try {
      sqlite.run("INSERT INTO identity_groups(shop_id,id,name,assets_json,created_at,updated_at) VALUES ('shop','members','Members','[]',?,?)", [NOW, NOW]);
      sqlite.run(`UPDATE pricing_configs SET provider_json=json_set(provider_json,'$.identityTiers',
        json_array(json_object('id','member','identityGroupIds',json_array('members'),'rules',json_extract(provider_json,'$.rules'))))
        WHERE id='play'`);
      const stale = await scan("cabinet");
      expect(stale.state.billing.preview.started[1].pricingTierId).toBeNull();
      sqlite.run("UPDATE pricing_configs SET provider_json=json_set(provider_json,'$.rules[0].pricing.unitPrice',3000) WHERE id='base'");
      const denied = await stale.confirm({ expectedRevision: stale.state.billing.preview.revision });
      expect(denied.status).toBe(409);
      expect(denied.body.error.code).toBe("PRICING_STATE_REVISION_MISMATCH");
      expect(active()).toEqual([]);

      const fresh = await scan("cabinet");
      expect((await fresh.confirm({ expectedRevision: fresh.state.billing.preview.revision })).status).toBe(200);
      expect(sqlite.query(`SELECT COUNT(*) n FROM sessions s JOIN pricing_config_versions v
        ON v.version_id=json_extract(s.metadata_json,'$.pricingTierVersionId') WHERE v.config_id='base' AND v.version=2`).get()).toEqual({ n: 1 });
    } finally { sqlite.close(); }
  });

  it.each(["add", "amount", "hours", "disable", "archive", "delete"])("rejects an old quote after a shared cap change (%s)", async (change) => {
    const { sqlite, scan, active } = await fixture();
    try {
      if (change !== "add") dailyCap(sqlite, 100);
      const stale = await scan("cabinet");
      expect(stale.state.billing.rules.caps.shared[0]?.priceCap).toBe(change === "add" ? undefined : 1);
      switch (change) {
        case "add": dailyCap(sqlite, 100); break;
        case "amount": sqlite.run("UPDATE pricing_configs SET provider_json=json_set(provider_json,'$.rules[0].priceCap',3000) WHERE id='daily'"); break;
        case "hours": sqlite.run("UPDATE pricing_configs SET provider_json=json_set(provider_json,'$.rules[0].timeRange.start','08:00') WHERE id='daily'"); break;
        case "disable": sqlite.run("UPDATE pricing_configs SET enabled=0 WHERE id='daily'"); break;
        case "archive": sqlite.run("UPDATE pricing_configs SET status='archived',enabled=0 WHERE id='daily'"); break;
        case "delete": sqlite.run("DELETE FROM pricing_configs WHERE id='daily'"); break;
      }
      const denied = await stale.confirm({ expectedRevision: stale.state.billing.preview.revision });
      expect(denied.status).toBe(409);
      expect(denied.body.error.code).toBe("PRICING_STATE_REVISION_MISMATCH");
      expect(active()).toEqual([]);
      const fresh = await scan("cabinet");
      if (change === "amount") expect(fresh.state.billing.rules.caps.shared[0].priceCap).toBe(30);
      expect((await fresh.confirm({ expectedRevision: fresh.state.billing.preview.revision })).status).toBe(200);
    } finally { sqlite.close(); }
  });

  it.each(["add", "replace", "remove"])("rolls back the entire start if shared caps change after confirmation checks (%s)", async (change) => {
    const { sqlite, scan, active, env } = await fixture();
    try {
      if (change !== "add") dailyCap(sqlite, 100);
      const quote = await scan("cabinet");
      // Publish between the orchestrator's last read and the atomic visit batch.
      const prepare = env.DB.prepare.bind(env.DB);
      let published = false;
      const race = spyOn(env.DB, "prepare").mockImplementation(sql => {
        if (!published && sql.startsWith("INSERT INTO sessions ")) {
          published = true;
          if (change === "add") dailyCap(sqlite, 100);
          else if (change === "remove") sqlite.run("UPDATE pricing_configs SET enabled=0 WHERE id='daily'");
          else sqlite.run("UPDATE pricing_configs SET provider_json=json_set(provider_json,'$.rules[0].priceCap',3000) WHERE id='daily'");
        }
        return prepare(sql);
      });
      const denied = await quote.confirm({ expectedRevision: quote.state.billing.preview.revision }).finally(() => race.mockRestore());
      expect(published).toBe(true);
      expect(denied.status).toBe(409);
      expect(denied.body.error.code).toBe("PRICING_STATE_REVISION_MISMATCH");
      expect(active()).toEqual([]);
      expect(sqlite.query("SELECT 1 FROM session_pricing_releases").get()).toBeNull();
      expect(sqlite.query("SELECT 1 FROM shop_events WHERE name='session.started'").get()).toBeNull();
    } finally { sqlite.close(); }
  });

  it("ignores unrelated price changes and keeps an unsettled player's original shared caps", async () => {
    const { sqlite, scan, call } = await fixture();
    try {
      dailyCap(sqlite, 100);
      dailyCap(sqlite, 500, "second");
      const first = await scan("front-desk");
      sqlite.run("UPDATE pricing_configs SET name='Other' WHERE id='special'");
      expect((await first.confirm({ expectedRevision: first.state.billing.preview.revision })).status).toBe(200);
      const extra = await scan("cabinet");
      sqlite.run("UPDATE pricing_configs SET enabled=0 WHERE kind='time.cap'");
      expect((await extra.confirm({ expectedRevision: extra.state.billing.preview.revision })).status).toBe(200);
      expect(sqlite.query("SELECT COUNT(DISTINCT release_id) AS releases FROM session_pricing_releases").get()).toEqual({ releases: 1 });
      // Keep both charges in one cap window even if this test runs near midnight.
      sqlite.run(`UPDATE sessions SET status='closed', started_at='2026-12-01T10:00:00.000Z',
        ended_at='2026-12-01T10:05:00.000Z' WHERE status='active'`);
      const quote = await call("POST", "/api/v1/shops/shop-code/staff/players/p1/checkout/preview", OWNER);
      expect(quote.body.settlementPreview.total).toBe(1);
    } finally { sqlite.close(); }
  });

  it("previews the player's tier rules, rejects stale prices and pins each newly opened plan", async () => {
    const { sqlite, scan, active, call, env } = await fixture();
    try {
      sqlite.run("INSERT INTO asset_definitions(shop_id,type,code,name,stackable,status) VALUES ('shop','pass','month','Monthly',1,'active')");
      sqlite.run("INSERT INTO asset_holdings(shop_id,id,player_id,asset_type,asset_code,quantity) VALUES ('shop','card','p1','pass','month',1)");
      sqlite.run("INSERT INTO identity_groups(shop_id,id,name,assets_json,created_at,updated_at) VALUES ('shop','members','Members',?,?,?)",
        [JSON.stringify([{ type: "pass", code: "month" }]), NOW, NOW]);
      for (const [id, price] of [["base", 0], ["play", 1250]] as const) {
        const url = `/api/v1/shops/shop-code/staff/pricing-configs/${id}`;
        const current = (await call("GET", url, OWNER)).body.pricingConfig;
        const rule = { id: "member-hour", label: "Members", priority: 0, timeRange: { start: "00:00", end: "00:00" },
          pricing: { unitMinutes: 30, unitPrice: price / 100, roundGraceMinutes: 0, priceCap: price / 100 } };
        const tier = { id: id + "-member", name: "Monthly", identityGroupIds: ["members"], rules: [rule] };
        const identityTiers = [tier, { ...tier, id: "unused-tier" }];
        const patch = { name: current.name, enabled: true, provider: { ...current.provider, identityTiers } };
        const wrong = await call("PATCH", url, OWNER, { ...patch, provider: {
          ...patch.provider, identityTiers: [{ ...tier, identityGroupIds: ["another-shop"] }],
        } });
        expect(wrong.body.error.code).toBe("IDENTITY_GROUP_NOT_FOUND");
        const saved = await call("PATCH", url, OWNER, patch);
        expect(saved.status).toBe(200);
        expect(saved.body.pricingConfig.provider.identityTiers).toEqual(identityTiers);
        const legacy = await call("PATCH", url, OWNER, {
          name: current.name, enabled: true, provider: current.provider,
        });
        expect(legacy.body.pricingConfig.provider.identityTiers).toEqual(identityTiers);
      }
      const deletion = await call("DELETE", "/api/v1/shops/shop-code/staff/identity-groups/members", OWNER);
      expect(deletion.body.error.code).toBe("IDENTITY_GROUP_IN_USE");
      const member = await scan("cabinet");
      expect(member.state.billing.preview.started.map((item: { pricingTierId: string }) => item.pricingTierId)).toEqual(["base-member", "play-member"]);
      expect(member.state.billing.rules.plans.map((item: any) => item.config.provider.rules[0].pricing.unitPrice)).toEqual([12.5, 0]);
      expect(member.state.billing.rules.plans[0].config.provider).not.toHaveProperty("identityTiers");
      const priceChange = await scan("cabinet");
      sqlite.run("UPDATE pricing_configs SET name='Updated' WHERE shop_id='shop' AND id='play'");
      expect((await priceChange.confirm({ expectedRevision: priceChange.state.billing.preview.revision })).body.error.code)
        .toBe("PRICING_STATE_REVISION_MISMATCH");
      const latest = await scan("cabinet");
      sqlite.run("UPDATE asset_holdings SET expires_at='2000-01-01T00:00:00.000Z' WHERE id='card'");
      const stale = await latest.confirm({ expectedRevision: latest.state.billing.preview.revision });
      expect(stale.status).toBe(409);
      expect(stale.body.error.code).toBe("PRICING_STATE_REVISION_MISMATCH");
      expect(active()).toEqual([]);
      const stalePage = await call("POST", "/api/v1/devices/session/action", PLAYER, {
        action: "entry", ticket: latest.ticket, operationId: crypto.randomUUID(),
        payload: { consent: true, expectedRevision: latest.state.billing.preview.revision },
      });
      expect(stalePage.body.ok).toBe(false);
      expect(stalePage.body.notices[0].code).toBe("PRICING_STATE_REVISION_MISMATCH");
      expect(stalePage.body.page.blocks).toContainEqual(expect.objectContaining({ text: "Updated · 计费档位 · 普通价" }));
      const ordinary = await scan("cabinet");
      expect(ordinary.state.billing.preview.started[1].pricingTierId).toBeNull();
      expect(ordinary.state.billing.rules.plans[0].config.provider.rules[0].pricing.unitPrice).toBe(1);

      sqlite.run("UPDATE asset_holdings SET expires_at=NULL WHERE id='card'");
      const fresh = await scan("cabinet");
      expect((await fresh.confirm({ expectedRevision: fresh.state.billing.preview.revision })).status).toBe(200);
      sqlite.run("UPDATE asset_holdings SET quantity=0 WHERE id='card'");
      const stored = sqlite.query(`SELECT json_extract(s.metadata_json,'$.pricingTierId') AS tier
        FROM sessions s JOIN session_pricing_releases b ON b.shop_id=s.shop_id AND b.session_id=s.id
        JOIN pricing_releases r ON r.shop_id=b.shop_id AND r.id=b.release_id
        WHERE json_extract(s.metadata_json,'$.pricingTierVersionId') IN (SELECT value FROM json_each(r.version_ids_json))
        ORDER BY tier`).all();
      expect(stored).toEqual([{ tier: "base-member" }, { tier: "play-member" }]);
      const again = await call("POST", "/api/v1/shops/shop-code/staff/players/p1/session/preview", OWNER, { pricingConfigId: "play" });
      expect(again.body.pricingTiers.map((item: any) => item.pricingTierId)).toEqual(["base-member", "play-member"]);
      expect(active()).toHaveLength(2);
      expect(() => sqlite.run(`INSERT INTO sessions(shop_id,id,player_id,started_at,status,pricing_config_ids_json,payment_status,metadata_json)
        VALUES ('shop','stale-start','p1',?,'active','["special"]','unpaid','{"pricingTierVersionId":"outdated-version"}')`, [NOW]))
        .toThrow("PRICING_STATE_REVISION_MISMATCH");
      expect(active()).toHaveLength(2);

      // New publications and revoked membership cannot change an unsettled visit.
      sqlite.run("UPDATE pricing_configs SET provider_json=json_remove(provider_json,'$.identityTiers') WHERE shop_id='shop'");
      sqlite.run("UPDATE sessions SET started_at=? WHERE shop_id='shop'", [new Date(Date.now() - 5 * 60_000).toISOString()]);
      const root = "/api/v1/shops/shop-code/staff/players/p1";
      const quote = await call("POST", root + "/checkout/preview", OWNER);
      expect(quote.body.settlementPreview.total).toBe(12.5);
      const browser = await call("GET", root + "/billing-inputs", OWNER);
      const snapshot = hydrateLiveBillingSnapshot(browser.body.billingSnapshot);
      const playerBill = await call("GET", "/api/v1/shops/shop-code/player/billing-inputs", PLAYER);
      const inputs = playerBill.body.billingSnapshot;
      expect(JSON.stringify(inputs)).not.toContain("unused-tier");
      expect(JSON.stringify(inputs)).not.toContain('"members"');
      expect((await createLiveBillingCalculator(hydrateLiveBillingSnapshot(inputs)).previewCheckout("p1")).settlementPreview.total).toBe(centsOf(12.5));
      expect((await createLiveBillingCalculator(snapshot).previewCheckout("p1")).settlementPreview.total).toBe(centsOf(12.5));
      const live = await activityBill(env, "shop", "p1");
      expect(live?.bill.amountCents).toBe(1250);
      expect(live?.bill.planLabel).toContain("Updated（Members）");
      sqlite.run("INSERT INTO asset_holdings(shop_id,id,player_id,asset_type,asset_code,quantity) VALUES ('shop','funds','p1','currency','paid',3000)");
      const paid = await call("POST", root + "/checkout/confirm", OWNER, { operationId: crypto.randomUUID() });
      expect(paid.status).toBe(200);
      expect(paid.body.playerSettlement.total).toBe(12.5);
      expect(active()).toEqual([]);
    } finally { sqlite.close(); }
  });

  it("switches play to rest through another group's resource, keeping base running", async () => {
    const { scan, active } = await fixture();
    await (await scan("cabinet")).confirm();
    const baseStarted = active().find((s) => s.plan === "base")!.startedAt;

    const { state, confirm } = await scan("rest-entrance");
    expect(state.billing.preview).toMatchObject({ pricingConfigId: "rest" });
    expect(state.billing.preview.stopped.map((item: { planId: string }) => item.planId)).toEqual(["play"]);
    expect(state.billing.preview.kept.map((item: { planId: string }) => item.planId)).toEqual(["base"]);

    expect((await confirm({ expectedRevision: state.billing.preview.revision })).status).toBe(200);
    expect(active().map((s) => s.plan)).toEqual(["base", "rest"]);
    expect(active().find((s) => s.plan === "base")!.startedAt).toBe(baseStarted);
  });

  it("refuses a confirmation previewed against a state that has since changed", async () => {
    const { scan, active } = await fixture();
    const stale = await scan("rest-entrance");
    await (await scan("cabinet")).confirm();

    const refused = await stale.confirm({ expectedRevision: stale.state.billing.preview.revision });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.body.error.code).toBe("PRICING_STATE_REVISION_MISMATCH");
    expect(active().map((s) => s.plan)).toEqual(["base", "play"]);
  });

  it("bills a resource's own plan instead of its group's", async () => {
    const { scan, active } = await fixture();
    await (await scan("special-cabinet")).confirm();
    expect(active().map((s) => s.plan)).toEqual(["base", "special"]);
  });

  it("describes the plans a resource bills: its own first, then what it requires", async () => {
    const { scan } = await fixture();
    const own = (await scan("special-cabinet")).state.billing.rules;
    expect(own.source).toEqual({ kind: "resource" });
    expect(own.plans.map((plan: { config: { id: string }; role: string; requiredBy?: string }) => [plan.config.id, plan.role, plan.requiredBy ?? null]))
      .toEqual([["special", "resource", null], ["base", "required", "special"]]);
    expect(own.plans[0].config.provider.rules[0].pricing.unitPrice).toBeDefined();

    const grouped = (await scan("rest-entrance")).state.billing.rules;
    expect(grouped.source).toEqual({ kind: "group", groupName: "rest-area" });
    expect(grouped.plans.map((plan: { config: { id: string } }) => plan.config.id)).toEqual(["rest", "base"]);
  });

  it("states each cap over the plans and what was charged in its window before now", async () => {
    const { scan, sqlite } = await fixture();
    const today = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`).toISOString();
    dailyCap(sqlite, 300);
    // An earlier visit today, already settled: 1.50 on base, 2.00 against the 3.00 daily cap.
    sqlite.run(
      `INSERT INTO pricing_history_entries(shop_id,id,player_id,pricing_config_id,provider_id,rule_id,rule_anchor_at,session_id,amount,created_at)
       VALUES ('shop','h1','p1','base','base','base-rule',?,'old',150,?)`,
      [today, NOW],
    );
    sqlite.run(
      `INSERT INTO pricing_cap_history_entries(shop_id,id,player_id,cap_config_id,cap_rule_id,cap_anchor_at,included_pricing_config_ids_json,session_ids_json,amount,created_at)
       VALUES ('shop','c1','p1','daily','day',?,'["base","play"]','["old"]',200,?)`,
      [today, NOW],
    );

    const caps = (await scan("cabinet")).state.billing.rules.caps;
    expect(caps.plans.map((cap: { pricingConfigId: string; ruleLabel: string; priceCap: number; paidBefore: number }) =>
      [cap.pricingConfigId, cap.ruleLabel, cap.priceCap, cap.paidBefore]).sort()).toEqual([["base", "全天", 1000, 1.5], ["play", "全天", 1000, 0]]);
    expect(caps.shared).toMatchObject([{ pricingConfigId: "daily", name: "每日封顶", ruleLabel: "每日", priceCap: 3, paidBefore: 2, includedPricingConfigIds: ["base", "play", "rest", "special"] }]);

    // Base has been running since earlier today: what it charged so far counts too.
    await (await scan("rest-entrance")).confirm();
    const since = new Date(Math.max(Date.parse(today), Date.now() - 30 * 60_000) - 1000).toISOString();
    sqlite.run("UPDATE sessions SET started_at=? WHERE status='active'", [since]);
    const later = (await scan("cabinet")).state.billing.rules.caps;
    expect(later.plans.find((cap: { pricingConfigId: string }) => cap.pricingConfigId === "base").paidBefore).toBe(2.5);
    // Base and rest charged 1.00 each, but only 1.00 was left under the daily cap: it is full.
    expect(later.shared[0].paidBefore).toBe(3);
  });

  it("bills a resource without a group of its own through the default group's plan", async () => {
    const { scan, active } = await fixture();
    const { state, confirm } = await scan("front-desk");
    expect(state.billing.preview.pricingConfigId).toBe("base");
    await confirm();
    expect(active().map((s) => s.plan)).toEqual(["base"]);
  });

  it("lets a player use a resource of a group without a plan for free, with nothing to confirm or start", async () => {
    const { scan, active } = await fixture();
    const { state, confirm } = await scan("loose");
    expect(state.gate).toBe("ready");
    expect(state.billing).toBeNull();
    expect((await confirm()).body.error.code).toBe("RESOURCE_NOT_BILLED");
    expect(active()).toEqual([]);
  });

  it("still answers billingEnabled for released App Clips, derived from the plans", async () => {
    const { scan, call, sqlite } = await fixture();
    // The App Clip decodes the shop overview's billingEnabled as a required field.
    const overview = async () => (await call("GET", "/api/v1/shops/shop-code?pricing=raw", PLAYER)).body.shop.billingEnabled;
    expect(await overview()).toBe(true);
    // On a scanned resource it answers for that resource.
    expect((await scan("cabinet")).machine).toMatchObject({ billed: true, shop: { billingEnabled: true } });
    expect((await scan("loose")).machine).toMatchObject({ billed: false, shop: { billingEnabled: false } });
    sqlite.run("UPDATE resource_groups SET default_pricing_config_id=NULL WHERE id='default'");
    sqlite.run("UPDATE resource_groups SET default_pricing_config_id=NULL");
    sqlite.run("UPDATE machines SET pricing_config_override_id=NULL");
    expect(await overview()).toBe(false);
  });

  it("leaves the default group free once its plan is cleared", async () => {
    const { scan, sqlite } = await fixture();
    sqlite.run("UPDATE resource_groups SET default_pricing_config_id=NULL WHERE id='default'");
    expect((await scan("front-desk")).state.gate).toBe("ready");
    // Other groups keep billing by their own plans.
    expect((await scan("cabinet")).state.gate).toBe("entry");
  });

  it("tells the player, in their words, when a plan this resource needs is disabled", async () => {
    const { scan, sqlite } = await fixture();
    sqlite.run("UPDATE pricing_configs SET enabled=0 WHERE id='base'");
    const { state } = await scan("special-cabinet");
    expect(state.billing.error).toEqual({ code: "PRICING_REQUIREMENT_UNAVAILABLE", message: "暂时无法开始计费，请联系店员" });
  });
});

describe("resource groups", () => {
  beforeEach(() => clearShopDependenciesCache());
  afterEach(() => clearShopDependenciesCache());

  it("tells connected bots to reread their settings when a group's or the default plan changes", async () => {
    const { app, env } = await fixture();
    let told = 0;
    (env as unknown as Record<string, unknown>).SHOP_HUB = { getByName: () => ({ botsChanged: async () => { told++; } }) };
    const pending: Promise<unknown>[] = [];
    const patch = async (path: string, body: unknown) => {
      await app.fetch(new Request(`https://prism.test${path}`, {
        method: "PATCH", headers: { authorization: `Bearer ${OWNER}`, "content-type": "application/json" }, body: JSON.stringify(body),
      }), env, { waitUntil: (promise: Promise<unknown>) => pending.push(promise), passThroughOnException() {} } as never);
      await Promise.all(pending.splice(0));
    };
    await patch("/api/v1/merchant/resource-groups/game", { shopId: "shop", defaultPricingConfigId: null });
    await patch("/api/v1/merchant/resource-groups/default", { shopId: "shop", defaultPricingConfigId: "special" });
    // A bot's cached billingEnabled would otherwise keep refusing or admitting entry.
    expect(told).toBe(2);
  });

  it("edits the default group like any other, except that it cannot be deleted", async () => {
    const { call, sqlite, scan } = await fixture();
    const listed = await call("GET", "/api/v1/merchant/resource-groups?shopId=shop", OWNER);
    expect(listed.body.resourceGroups[0]).toMatchObject({ id: "default", isDefault: true, defaultPricingConfigId: "base", resourceCount: 1 });

    const renamed = await call("PATCH", "/api/v1/merchant/resource-groups/default", OWNER, { shopId: "shop", name: "大厅", defaultPricingConfigId: "special" });
    expect(renamed.body.resourceGroup).toMatchObject({ id: "default", name: "大厅", defaultPricingConfigId: "special" });
    expect(sqlite.query("SELECT default_pricing_config_id AS plan FROM resource_groups WHERE id='default'").get()).toEqual({ plan: "special" });
    // Pausing it pauses the resources that have no group of their own.
    await call("PATCH", "/api/v1/merchant/resource-groups/default", OWNER, { shopId: "shop", enabled: false });
    expect((await scan("front-desk")).state.billing.error.code).toBe("RESOURCE_GROUP_DISABLED");
    expect((await call("DELETE", "/api/v1/merchant/resource-groups/default?shopId=shop", OWNER)).status).toBe(400);
  });

  it("treats a shop without a stored default group as a free one", async () => {
    const { scan, sqlite } = await fixture();
    sqlite.run("DELETE FROM resource_groups WHERE id='default'");
    expect((await scan("front-desk")).state.gate).toBe("ready");
  });

  it("creates a group, moves a resource into it and refuses to delete it while used", async () => {
    const { call, scan, active } = await fixture();
    const created = await call("POST", "/api/v1/merchant/resource-groups", OWNER, { shopId: "shop", name: "包间", defaultPricingConfigId: "special" });
    expect(created.status).toBe(201);
    const groupId = created.body.resourceGroup.id;

    const moved = await call("PATCH", "/api/v1/merchant/machines/front-desk", OWNER, { resourceGroupId: groupId });
    expect(moved.body.machine).toMatchObject({ resourceGroupId: groupId, pricingConfigOverrideId: null });
    await (await scan("front-desk")).confirm();
    expect(active().map((s) => s.plan)).toEqual(["base", "special"]);

    expect((await call("DELETE", `/api/v1/merchant/resource-groups/${groupId}?shopId=shop`, OWNER)).body.error.code).toBe("RESOURCE_GROUP_IN_USE");
    await call("PATCH", "/api/v1/merchant/machines/front-desk", OWNER, { resourceGroupId: "default" });
    expect((await call("DELETE", `/api/v1/merchant/resource-groups/${groupId}?shopId=shop`, OWNER)).status).toBe(200);
  });

  it("refuses archiving a plan a group, the default group or a resource bills through", async () => {
    const { call } = await fixture();
    const archive = (id: string) => call("POST", `/api/v1/shops/shop-code/staff/pricing-configs/${id}/archive`, OWNER);
    const refused = await archive("special");
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatchObject({ code: "PRICING_CONFIG_IN_USE" });
    expect(refused.body.error.message).toContain("资源「special-cabinet」");
    expect((await archive("base")).body.error.message).toContain("默认资源组");
  });

  it("refuses a plan that is not a time plan of the shop", async () => {
    const { call } = await fixture();
    const refused = await call("POST", "/api/v1/merchant/resource-groups", OWNER, { shopId: "shop", name: "X", defaultPricingConfigId: "missing" });
    expect(refused.body.error.code).toBe("RESOURCE_PRICING_INVALID");
    const override = await call("PATCH", "/api/v1/merchant/machines/cabinet", OWNER, { pricingConfigOverrideId: "missing" });
    expect(override.body.error.code).toBe("RESOURCE_PRICING_INVALID");
  });
});

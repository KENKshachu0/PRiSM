import { beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import {
  ALL_READ_PERMISSIONS,
  ALL_STAFF_PERMISSIONS,
  permissionsForPreset,
} from "@prism/core";
import { splitD1MigrationStatements } from "@prism/storage-sql";
import type { D1BoundStatementLike, D1DatabaseLike, SqlValue } from "@prism/adapter-d1";
import type { Env } from "../src/bindings.js";
import { createApp } from "../src/app.js";
import { sha256 } from "../src/crypto.js";
import { clearShopDependenciesCache } from "../src/middleware/tenant.js";
import { clearRateLimitMemory } from "../src/middleware/rate-limit.js";
import { billingSetupStatements } from "../src/routes/platform/shops.js";
import { listAccessibleShopsForUser } from "../src/mcp-authorizations.js";
import { mcpPermissionAllowedForShop } from "../src/mcp-permissions.js";

const MIGRATION = "20261201171957_shop_member_permissions.sql";
const migrationsDir = resolve(import.meta.dir, "../../../migrations");

function applyMigrationFile(sqlite: Database, name: string) {
  for (const sql of splitD1MigrationStatements(readFileSync(resolve(migrationsDir, name), "utf8"))) {
    sqlite.run(sql);
  }
}

function applyAllMigrations(sqlite: Database, before?: string) {
  const files = readdirSync(migrationsDir)
    .filter((file) => file.endsWith(".sql") && (!before || file < before))
    .sort();
  for (const name of files) applyMigrationFile(sqlite, name);
}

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
            return { results: db.query(sql).all(...values) as T[] };
          },
          async run() {
            const res = db.run(sql, values);
            return { success: true, meta: { changes: res.changes } };
          },
        };
      },
    };
  }

  async batch(statements: readonly D1BoundStatementLike[]) {
    this.db.run("BEGIN");
    try {
      for (const statement of statements) await statement.run();
      this.db.run("COMMIT");
    } catch (error) {
      this.db.run("ROLLBACK");
      throw error;
    }
    return [];
  }
}

async function createTestHarness() {
  const sqlite = new Database(":memory:");
  applyAllMigrations(sqlite);
  const db = new InMemoryD1Database(sqlite);
  const app = createApp();
  const env = {
    DB: db,
    PUBLIC_ORIGIN: "https://prism.test",
    ALLOW_SELF_SERVE_SIGNUP: "false",
    DISABLE_MOCK_AUTH: "true",
  } as unknown as Env;

  const shopId = "shop-perm-1";
  const shopCode = "PERM01";
  const now = new Date().toISOString();

  sqlite.run(
    "INSERT INTO users(id,role,created_at,updated_at) VALUES ('owner','user',?,?),('co_owner','user',?,?),('staff1','user',?,?),('staff2','user',?,?)",
    [now, now, now, now, now, now, now, now],
  );
  sqlite.run(
    `INSERT INTO auth_identities(id,user_id,provider,provider_subject,username,display_name,created_at,updated_at) VALUES
     ('id-owner','owner','munet','sub-owner','owner_user','店主',?,?),
     ('id-co','co_owner','munet','sub-co','co_owner_user','前店主',?,?),
     ('id-s1','staff1','munet','sub-s1','staff1_user','店员甲',?,?),
     ('id-s2','staff2','munet','sub-s2','staff2_user','店员乙',?,?)`,
    [now, now, now, now, now, now, now, now],
  );
  sqlite.run(
    "INSERT INTO shops(id,public_id,name,latitude,longitude,radius_meters,created_by,created_at,updated_at) VALUES (?,?,?,0,0,80,'owner',?,?)",
    [shopId, shopCode, "权限测试店", now, now],
  );
  await db.batch(
    billingSetupStatements(
      db,
      shopId,
      {
        paidName: "充值余额",
        freeName: "赠送余额",
        hourlyPrice: 20,
        graceMinutes: 10,
        dailyCap: 100,
        autoRegister: false,
        botContact: "",
      },
      "Asia/Shanghai",
    ).statements,
  );
  sqlite.run("UPDATE shop_billing_settings SET billing_enabled=1 WHERE shop_id=?", [shopId]);
  sqlite.run(
    `INSERT INTO shop_members(id,shop_id,user_id,role,permissions_json,created_at) VALUES
     ('m-owner',?, 'owner', 'owner', '[]', ?),
     ('m-co',   ?, 'co_owner', 'owner', '[]', ?),
     ('m-s1',   ?, 'staff1', 'staff', '[]', ?),
     ('m-s2',   ?, 'staff2', 'staff', '[]', ?)`,
    [shopId, now, shopId, now, shopId, now, shopId, now],
  );

  const sessions = new Map<string, string>();
  for (const userId of ["owner", "co_owner", "staff1", "staff2"]) {
    const token = `tok-${userId}`;
    const hash = await sha256(token);
    sqlite.run(
      "INSERT INTO auth_sessions(id,user_id,token_hash,expires_at,created_at) VALUES (?,?,?,?,?)",
      [`sess-${userId}`, userId, hash, "2099-01-01T00:00:00.000Z", now],
    );
    sessions.set(userId, token);
  }

  async function req(
    userId: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; json: any }> {
    const headers: Record<string, string> = {
      Cookie: `arcadelink_session=${sessions.get(userId)}`,
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await app.fetch(
      new Request(`https://prism.test${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      }),
      env,
    );
    const text = await response.text();
    let raw: any = null;
    try {
      raw = text ? JSON.parse(text) : null;
    } catch {
      raw = text;
    }
    const json = raw && typeof raw === "object" && "data" in raw ? raw.data : raw;
    return { status: response.status, json };
  }

  return { sqlite, db, env, shopId, shopCode, req };
}

describe("shop_member_permissions migration", () => {
  it("revokes demoted-owner staff_users leftovers and backfills legacy manager/viewer permissions", () => {
    const sqlite = new Database(":memory:");
    applyAllMigrations(sqlite, MIGRATION);
    const now = new Date().toISOString();

    sqlite.run(
      "INSERT INTO users(id,role) VALUES ('u_owner','user'),('u_demoted','user'),('u_mgr','user'),('u_vwr','user'),('u_dis','user'),('u_fresh','user')",
    );
    sqlite.run(
      "INSERT INTO shops(id,public_id,name,latitude,longitude,radius_meters,created_by) VALUES ('s1','S1','Test Shop',0,0,80,'u_owner')",
    );
    sqlite.run(
      `INSERT INTO shop_members(id,shop_id,user_id,role) VALUES
       ('m_owner','s1','u_owner','owner'),
       ('m_demoted','s1','u_demoted','staff'),
       ('m_mgr','s1','u_mgr','staff'),
       ('m_vwr','s1','u_vwr','staff'),
       ('m_dis','s1','u_dis','staff'),
       ('m_fresh','s1','u_fresh','staff')`,
    );

    const legacyStaff: [string, string, string][] = [
      ["u_owner", "owner", "active"],
      ["u_demoted", "owner", "active"], // historical demoted-owner leftover
      ["u_mgr", "manager", "active"],
      ["u_vwr", "viewer", "active"],
      ["u_dis", "manager", "disabled"],
    ];
    for (const [userId, role, status] of legacyStaff) {
      const staffId = `account:${userId}`;
      sqlite.run(
        "INSERT INTO staff_users(shop_id,id,username,display_name,password_hash,password_salt,role,status,created_at,updated_at) VALUES ('s1',?,?,?,'h','s',?,?,?,?)",
        [staffId, staffId, userId, role, status, now, now],
      );
      sqlite.run(
        "INSERT INTO shop_staff_accounts(shop_id,user_id,staff_id) VALUES ('s1',?,?)",
        [userId, staffId],
      );
    }

    applyMigrationFile(sqlite, MIGRATION);

    const members = sqlite
      .query("SELECT user_id, role, permissions_json FROM shop_members ORDER BY user_id")
      .all() as { user_id: string; role: string; permissions_json: string }[];
    const byUser = new Map(members.map((m) => [m.user_id, JSON.parse(m.permissions_json) as string[]]));

    expect(byUser.get("u_owner")).toEqual([]);
    expect(byUser.get("u_demoted")).toEqual([]);
    expect(byUser.get("u_mgr")).toEqual([...ALL_STAFF_PERMISSIONS]);
    expect(byUser.get("u_vwr")).toEqual([...ALL_READ_PERMISSIONS]);
    expect(byUser.get("u_dis")).toEqual([]);
    expect(byUser.get("u_fresh")).toEqual([]);

    const demotedStaff = sqlite
      .query("SELECT role, status FROM staff_users WHERE id='account:u_demoted'")
      .get() as { role: string; status: string };
    expect(demotedStaff.status).toBe("disabled");

    const ownerStaff = sqlite
      .query("SELECT role, status FROM staff_users WHERE id='account:u_owner'")
      .get() as { role: string; status: string };
    expect(ownerStaff).toEqual({ role: "owner", status: "active" });

    sqlite.close();
  });
});

describe("fine-grained shop permissions", () => {
  beforeEach(() => {
    clearShopDependenciesCache();
    clearRateLimitMemory();
  });

  it("revokes all permissions and disables staff_users when demoting an owner to staff", async () => {
    const { sqlite, shopId, shopCode, req } = await createTestHarness();

    // Co-owner creates a player (this creates active staff_users.role='owner')
    const created = await req("co_owner", "POST", `/api/v1/shops/${shopCode}/staff/players`, {
      displayName: "测试玩家",
    });
    expect(created.status).toBe(201);

    const beforeDemote = sqlite
      .query("SELECT role, status FROM staff_users WHERE shop_id=? AND id='account:co_owner'")
      .get(shopId) as { role: string; status: string };
    expect(beforeDemote).toEqual({ role: "owner", status: "active" });

    // Owner demotes co_owner to staff via /api/v1/merchant/shop-members
    const demoted = await req("owner", "POST", "/api/v1/merchant/shop-members", {
      shopId,
      user: "co_owner_user",
      role: "staff",
    });
    expect(demoted.status).toBe(200);
    expect(demoted.json.ok).toBe(true);
    const demotedRow = sqlite
      .query("SELECT role, permissions_json FROM shop_members WHERE shop_id=? AND user_id='co_owner'")
      .get(shopId) as { role: string; permissions_json: string };
    expect(demotedRow).toEqual({ role: "staff", permissions_json: "[]" });

    // staff_users row is disabled (no leftover active owner role)
    const afterDemote = sqlite
      .query("SELECT role, status FROM staff_users WHERE shop_id=? AND id='account:co_owner'")
      .get(shopId) as { role: string; status: string };
    expect(afterDemote.status).toBe("disabled");

    // GET /staff/me returns 200 with zero permissions (not 403) so UI shows friendly empty state
    const me = await req("co_owner", "GET", `/api/v1/shops/${shopCode}/staff/me`);
    expect(me.status).toBe(200);
    expect(me.json.staff).toMatchObject({
      role: "none",
      isOwner: false,
      canWrite: false,
      permissions: [],
    });

    // GET /billing-members never leaks stale "owner"
    const billingMembers = await req("owner", "GET", `/api/v1/shops/${shopCode}/billing-members`);
    expect(billingMembers.status).toBe(200);
    const coRow = billingMembers.json.members.find((m: any) => m.userId === "co_owner");
    expect(coRow.billingRole).toBe("none");
    expect(coRow.permissions).toEqual([]);

    // Demoted owner gets 403 on all protected endpoints
    for (const [method, path, body] of [
      ["GET", `/api/v1/shops/${shopCode}/staff/players`],
      ["POST", `/api/v1/shops/${shopCode}/staff/players`, { displayName: "不应成功" }],
      ["GET", `/api/v1/shops/${shopCode}/staff/live-players`],
      ["GET", `/api/v1/shops/${shopCode}/staff/reports/summary`],
      ["GET", `/api/v1/shops/${shopCode}/staff/settings`],
      ["GET", `/api/v1/shops/${shopCode}/staff/device-settings`],
      ["GET", `/api/v1/merchant/machines?shopId=${shopId}`],
      ["GET", `/api/v1/merchant/shop-members?shopId=${shopId}`],
      ["GET", `/api/v1/shops/${shopCode}/data/export-status`],
    ] as const) {
      const res = await req("co_owner", method, path, body);
      expect(res.status).toBe(403);
    }

    sqlite.close();
  });

  it("enforces module-level permissions and operational vs owner settings boundaries", async () => {
    const { sqlite, shopId, shopCode, req } = await createTestHarness();

    // Create a player as owner for testing player/session routes
    const playerRes = await req("owner", "POST", `/api/v1/shops/${shopCode}/staff/players`, {
      displayName: "目标玩家",
    });
    expect(playerRes.status).toBe(201);
    const playerId = playerRes.json.player.id;

    // Cannot modify owner permissions
    const ownerPermAttempt = await req(
      "owner",
      "PUT",
      "/api/v1/merchant/shop-members/m-owner/permissions",
      { permissions: [] },
    );
    expect(ownerPermAttempt.status).toBe(409);

    // Grant staff1 cashier preset
    const cashierPerms = permissionsForPreset("cashier");
    const grantCashier = await req(
      "owner",
      "PUT",
      "/api/v1/merchant/shop-members/m-s1/permissions",
      { permissions: cashierPerms },
    );
    expect(grantCashier.status).toBe(200);
    expect(grantCashier.json.permissions).toEqual(cashierPerms);

    const meCashier = await req("staff1", "GET", `/api/v1/shops/${shopCode}/staff/me`);
    expect(meCashier.status).toBe(200);
    expect(meCashier.json.staff.isOwner).toBe(false);
    expect(meCashier.json.staff.canWrite).toBe(true);
    expect(meCashier.json.staff.permissions).toEqual(cashierPerms);

    // Cashier ALLOWED routes
    expect((await req("staff1", "GET", `/api/v1/shops/${shopCode}/staff/live-players`)).status).toBe(200);
    expect((await req("staff1", "GET", `/api/v1/shops/${shopCode}/staff/players`)).status).toBe(200);
    expect((await req("staff1", "GET", `/api/v1/shops/${shopCode}/staff/orders`)).status).toBe(200);
    expect((await req("staff1", "GET", `/api/v1/merchant/machines?shopId=${shopId}`)).status).toBe(200);

    // Cashier DENIED routes
    expect((await req("staff1", "POST", `/api/v1/shops/${shopCode}/staff/players`, { displayName: "越权" })).status).toBe(403);
    expect((await req("staff1", "POST", `/api/v1/shops/${shopCode}/staff/players/${playerId}/wallet/adjustment`, { amount: 10, reason: "test" })).status).toBe(403);
    expect((await req("staff1", "POST", `/api/v1/shops/${shopCode}/staff/players/${playerId}/checkout/override`, { finalTotal: 0, reason: "free" })).status).toBe(403);
    expect((await req("staff1", "GET", `/api/v1/shops/${shopCode}/staff/pricing-configs/changes`)).status).toBe(403);
    expect((await req("staff1", "POST", `/api/v1/shops/${shopCode}/staff/pricing-configs`, {})).status).toBe(403);
    expect((await req("staff1", "GET", `/api/v1/shops/${shopCode}/staff/asset-definitions`)).status).toBe(403);
    expect((await req("staff1", "GET", `/api/v1/shops/${shopCode}/staff/reports/summary`)).status).toBe(403);
    expect((await req("staff1", "GET", `/api/v1/merchant/events?shopId=${shopId}`)).status).toBe(403);
    expect((await req("staff1", "GET", `/api/v1/shops/${shopCode}/staff/device-settings`)).status).toBe(403);
    expect((await req("staff1", "GET", `/api/v1/shops/${shopCode}/staff/settings`)).status).toBe(403);

    // Grant staff2 resources.manage ONLY (auto-includes resources.read)
    const grantResMgr = await req(
      "owner",
      "PUT",
      "/api/v1/merchant/shop-members/m-s2/permissions",
      { permissions: ["resources.manage"] },
    );
    expect(grantResMgr.status).toBe(200);
    expect(grantResMgr.json.permissions).toEqual(["resources.read", "resources.manage"]);

    // resources.manage can read & update /staff/device-settings, NOT /staff/settings or /staff/reports/settings
    expect((await req("staff2", "GET", `/api/v1/shops/${shopCode}/staff/device-settings`)).status).toBe(200);
    const putDevSettings = await req("staff2", "PUT", `/api/v1/shops/${shopCode}/staff/device-settings`, {
      operations: { coinCooldownMs: 4500 },
    });
    expect(putDevSettings.status).toBe(200);
    expect(putDevSettings.json.settings.operations.coinCooldownMs).toBe(4500);
    expect((await req("staff2", "GET", `/api/v1/shops/${shopCode}/staff/settings`)).status).toBe(403);
    expect((await req("staff2", "PUT", `/api/v1/shops/${shopCode}/staff/settings`, { operations: { coinCooldownMs: 4500 } })).status).toBe(403);
    expect((await req("staff2", "PUT", `/api/v1/shops/${shopCode}/staff/reports/settings`, { stayCapHours: 12 })).status).toBe(403);

    // Grant staff2 reports.manage ONLY (auto-includes reports.read)
    await req("owner", "PUT", "/api/v1/merchant/shop-members/m-s2/permissions", {
      permissions: ["reports.manage"],
    });
    expect((await req("staff2", "GET", `/api/v1/shops/${shopCode}/staff/reports/summary`)).status).toBe(200);
    expect((await req("staff2", "PUT", `/api/v1/shops/${shopCode}/staff/reports/settings`, { stayCapHours: 12 })).status).toBe(200);
    expect((await req("staff2", "GET", `/api/v1/shops/${shopCode}/staff/device-settings`)).status).toBe(403);
    expect((await req("staff2", "GET", `/api/v1/shops/${shopCode}/staff/settings`)).status).toBe(403);

    // Grant staff1 manager preset (all 18 permissions) — still blocked from owner-only routes
    await req("owner", "PUT", "/api/v1/merchant/shop-members/m-s1/permissions", {
      permissions: permissionsForPreset("manager"),
    });
    expect((await req("staff1", "GET", `/api/v1/shops/${shopCode}/staff/device-settings`)).status).toBe(200);
    expect((await req("staff1", "GET", `/api/v1/shops/${shopCode}/staff/reports/summary`)).status).toBe(200);
    expect((await req("staff1", "GET", `/api/v1/merchant/events?shopId=${shopId}`)).status).toBe(200);

    // Owner-only routes MUST still return 403 for full_manager
    for (const [method, path, body] of [
      ["GET", `/api/v1/shops/${shopCode}/staff/settings`],
      ["PUT", `/api/v1/shops/${shopCode}/staff/settings`, { billingEnabled: true }],
      ["GET", `/api/v1/merchant/shop-members?shopId=${shopId}`],
      ["POST", "/api/v1/merchant/shop-members", { shopId, user: "staff2_user", role: "staff" }],
      ["PUT", "/api/v1/merchant/shop-members/m-s2/permissions", { permissions: [] }],
      ["GET", `/api/v1/shops/${shopCode}/billing-members`],
      ["POST", `/api/v1/shops/${shopCode}/data/exports`, {}],
    ] as const) {
      const res = await req("staff1", method, path, body);
      expect(res.status).toBe(403);
    }

    sqlite.close();
  });

  it("maps fine-grained shop permissions to MCP permission ceilings", async () => {
    const { sqlite, db, req } = await createTestHarness();

    // Staff1 has no permissions initially -> not listed in accessible MCP shops
    const noneShops = await listAccessibleShopsForUser(db, {
      id: "staff1",
      role: "user",
    });
    expect(noneShops).toEqual([]);

    // Grant staff1 only resources.operate (auto-includes resources.read)
    const granted = await req("owner", "PUT", "/api/v1/merchant/shop-members/m-s1/permissions", {
      permissions: ["resources.operate"],
    });
    expect(granted.status).toBe(200);

    const shops = await listAccessibleShopsForUser(db, {
      id: "staff1",
      role: "user",
    });
    expect(shops).toHaveLength(1);
    const shopAccess = shops[0]!;
    expect(shopAccess.isOwner).toBe(false);
    expect(shopAccess.permissions).toEqual(["resources.read", "resources.operate"]);

    expect(mcpPermissionAllowedForShop("read:resources", shopAccess)).toBe(true);
    expect(mcpPermissionAllowedForShop("write:devices", shopAccess)).toBe(true);
    expect(mcpPermissionAllowedForShop("manage:authorizations", shopAccess)).toBe(true);
    expect(mcpPermissionAllowedForShop("write:resources", shopAccess)).toBe(false);
    expect(mcpPermissionAllowedForShop("read:players", shopAccess)).toBe(false);
    expect(mcpPermissionAllowedForShop("write:players", shopAccess)).toBe(false);
    expect(mcpPermissionAllowedForShop("write:sessions", shopAccess)).toBe(false);
    expect(mcpPermissionAllowedForShop("write:billing", shopAccess)).toBe(false);

    sqlite.close();
  });
});

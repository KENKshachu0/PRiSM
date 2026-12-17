import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { splitD1MigrationStatements } from "@prism/storage-sql";
import { tablesAfterMigration, writeFenceStatements } from "../src/deployment-gate.js";
import { initializeLocalDatabase } from "../src/local-server.js";

const migrationDir = resolve(import.meta.dir, "../../../migrations");
const STANDALONE_MIGRATION = "20261207174418_standalone_shop_bots.sql";
const NOW = "2026-12-07T00:00:00.000Z";
const FUTURE = "2099-01-01T00:00:00.000Z";

function readMigration(file: string): string {
  return readFileSync(resolve(migrationDir, file), "utf8");
}

function replayBeforeStandalone(sqlite: Database): string[] {
  const files = readdirSync(migrationDir)
    .filter((name) => name.endsWith(".sql") && name < STANDALONE_MIGRATION)
    .sort();
  for (const file of files) {
    const statements = splitD1MigrationStatements(readMigration(file));
    sqlite.transaction(() => {
      for (const statement of statements) sqlite.run(statement);
    })();
  }
  return files;
}

describe("migration 20261207174418: standalone shop_bots", () => {
  it("migrates legacy bots cleanly with PRAGMA foreign_keys=ON, malformed JSON, FKs, triggers, and write fences", () => {
    const sqlite = new Database(":memory:");
    sqlite.run("PRAGMA foreign_keys = ON;");

    replayBeforeStandalone(sqlite);

    sqlite.run(
      "INSERT INTO users(id, role, created_at, updated_at) VALUES ('u1', 'admin', ?, ?)",
      [NOW, NOW],
    );
    sqlite.run(
      "INSERT INTO shops(id, public_id, name, latitude, longitude, radius_meters, created_by, created_at, updated_at) VALUES ('s1', 's1', 'Shop 1', 31.23, 121.47, 100, 'u1', ?, ?)",
      [NOW, NOW],
    );
    sqlite.run(
      "INSERT INTO players(shop_id, id, status, created_at) VALUES ('s1', 'p1', 'active', ?)",
      [NOW],
    );
    sqlite.run(
      "INSERT INTO resource_groups(shop_id, id, name, enabled, created_at, updated_at) VALUES ('s1', 'rg1', 'Default', 1, ?, ?)",
      [NOW, NOW],
    );

    // 1) Pure Bot machine (QQ Official) with state, player_operations, shop_events, and machine_tickets.
    sqlite.run(
      `INSERT INTO machines(id, public_id, shop_id, name, hinata_url_encrypted, enabled, resource_group_id, created_at, updated_at)
       VALUES ('m-pure', 'pub-pure', 's1', 'Pure QQ Bot', '', 1, 'rg1', ?, ?)`,
      [NOW, NOW],
    );
    sqlite.run(
      `INSERT INTO device_capabilities(shop_id, device_id, capability, config_json, secret_json, created_at, updated_at)
       VALUES ('s1', 'm-pure', 'bot', '{"adapter":"qq_official","qqOfficial":{"appId":"10001"}}', '{"clientSecretEnc":"enc"}', ?, ?)`,
      [NOW, NOW],
    );
    sqlite.run(
      `INSERT INTO device_state(shop_id, device_id, capability, key, value_json, authority, changed_at)
       VALUES ('s1', 'm-pure', 'bot', 'observed_chats', '{"qqbot:g1":{"fetchedName":"Group 1"}}', 'observed', ?)`,
      [NOW],
    );
    sqlite.run(
      `INSERT INTO player_operations(shop_id, user_id, id, kind, status, request_hash, created_at, device_id)
       VALUES ('s1', 'u1', 'po-pure', 'bot.login', 'completed', 'h1', ?, 'm-pure')`,
      [NOW],
    );
    sqlite.run(
      `INSERT INTO shop_events(shop_id, id, device_id, capability, kind, name, origin, payload_json, occurred_at)
       VALUES ('s1', 'ev-pure', 'm-pure', 'bot', 'signal', 'bot.command', 'bot', '{"ok":true}', ?)`,
      [NOW],
    );
    sqlite.run(
      "INSERT INTO machine_tickets(token_hash, machine_id, expires_at) VALUES ('tk-pure', 'm-pure', ?)",
      [FUTURE],
    );

    // 2) Hybrid machine (bot + power): physical machine row, power capability/state, and ops must remain.
    sqlite.run(
      `INSERT INTO machines(id, public_id, shop_id, name, hinata_url_encrypted, enabled, pricing_config_override_id, created_at, updated_at)
       VALUES ('m-hybrid', 'pub-hybrid', 's1', 'Hybrid Resource', '', 1, 'plan-1', ?, ?)`,
      [NOW, NOW],
    );
    sqlite.run(
      `INSERT INTO device_capabilities(shop_id, device_id, capability, config_json, secret_json, created_at, updated_at)
       VALUES ('s1', 'm-hybrid', 'bot', '{"tokenId":"tok-1"}', '{}', ?, ?),
              ('s1', 'm-hybrid', 'power', '{}', '{}', ?, ?)`,
      [NOW, NOW, NOW, NOW],
    );
    sqlite.run(
      `INSERT INTO device_state(shop_id, device_id, capability, key, value_json, authority, changed_at)
       VALUES ('s1', 'm-hybrid', 'bot', 'qq_status', '{"connected":true}', 'observed', ?),
              ('s1', 'm-hybrid', 'power', 'state', '"on"', 'observed', ?)`,
      [NOW, NOW],
    );
    sqlite.run(
      `INSERT INTO player_operations(shop_id, user_id, id, kind, status, request_hash, created_at, device_id)
       VALUES ('s1', 'u1', 'po-hybrid', 'power.on', 'completed', 'h2', ?, 'm-hybrid')`,
      [NOW],
    );

    // 3) Pure Bot machine with device_operations history: machine row and event reference must be kept.
    sqlite.run(
      `INSERT INTO machines(id, public_id, shop_id, name, hinata_url_encrypted, enabled, created_at, updated_at)
       VALUES ('m-ops', 'pub-ops', 's1', 'Bot With Ops', '', 1, ?, ?)`,
      [NOW, NOW],
    );
    sqlite.run(
      `INSERT INTO device_capabilities(shop_id, device_id, capability, config_json, secret_json, created_at, updated_at)
       VALUES ('s1', 'm-ops', 'bot', '{}', '{}', ?, ?)`,
      [NOW, NOW],
    );
    sqlite.run(
      `INSERT INTO device_operations(shop_id, id, device_id, capability, action, status, requested_at)
       VALUES ('s1', 'do-1', 'm-ops', 'bot', 'bot.ping', 'succeeded', ?)`,
      [NOW],
    );
    sqlite.run(
      `INSERT INTO shop_events(shop_id, id, device_id, capability, kind, name, origin, payload_json, occurred_at)
       VALUES ('s1', 'ev-ops', 'm-ops', 'bot', 'signal', 'bot.command', 'bot', '{"kept":true}', ?)`,
      [NOW],
    );
    sqlite.run(
      `INSERT INTO player_operations(shop_id, user_id, id, kind, status, request_hash, created_at, device_id)
       VALUES ('s1', 'u1', 'po-ops', 'bot.ping', 'completed', 'h3', ?, 'm-ops')`,
      [NOW],
    );

    // 4) Legacy Bot rows with empty, invalid, and non-object JSON in config_json / secret_json.
    for (const [id, pubId, cfg, sec] of [
      ["m-empty", "pub-empty", "", ""],
      ["m-invalid", "pub-invalid", "not-json", "{bad"],
      ["m-array", "pub-array", "[]", "[1,2]"],
    ] as const) {
      sqlite.run(
        `INSERT INTO machines(id, public_id, shop_id, name, hinata_url_encrypted, enabled, created_at, updated_at)
         VALUES (?, ?, 's1', ?, '', 1, ?, ?)`,
        [id, pubId, `Bot ${id}`, NOW, NOW],
      );
      sqlite.run(
        `INSERT INTO device_capabilities(shop_id, device_id, capability, config_json, secret_json, created_at, updated_at)
         VALUES ('s1', ?, 'bot', ?, ?, ?, ?)`,
        [id, cfg, sec, NOW, NOW],
      );
    }

    // Prepare deployment gate maintenance fence & execute migration statements cleanly.
    const migrationSql = readMigration(STANDALONE_MIGRATION);
    const statements = splitD1MigrationStatements(migrationSql);
    const tablesBefore = (
      sqlite.query("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>
    ).map((row) => row.name);
    const tablesAfter = tablesAfterMigration(tablesBefore, statements);
    expect(tablesAfter).toContain("shop_bots");
    expect(tablesAfter).toContain("shop_bot_state");
    const fenceStatements = writeFenceStatements(tablesAfter);

    sqlite.run(
      `CREATE TABLE IF NOT EXISTS prism_deployment_gate (
        id TEXT PRIMARY KEY CHECK(id='global'),
        owner_hash TEXT NOT NULL,
        maintenance INTEGER NOT NULL CHECK(maintenance IN (0,1)),
        permit INTEGER NOT NULL DEFAULT 0 CHECK(permit IN (0,1)),
        checked INTEGER NOT NULL DEFAULT 0 CHECK(checked IN (0,1)),
        updated_at TEXT NOT NULL
      )`,
    );
    sqlite.run("INSERT INTO prism_deployment_gate VALUES ('global', 'owner', 1, 1, 0, ?)", [NOW]);

    sqlite.transaction(() => {
      for (const statement of statements) sqlite.run(statement);
      for (const statement of fenceStatements) sqlite.run(statement);
    })();
    sqlite.run("UPDATE prism_deployment_gate SET maintenance=0, permit=0, checked=1 WHERE id='global'");

    // Foreign keys must stay completely clean.
    expect(sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);

    // Check migrated shop_bots rows.
    const bots = sqlite
      .query("SELECT id, public_id, name, adapter, token_id, config_json, secret_json FROM shop_bots ORDER BY id")
      .all() as Array<{
      id: string;
      public_id: string;
      name: string;
      adapter: string;
      token_id: string | null;
      config_json: string;
      secret_json: string;
    }>;
    expect(bots.map((b) => b.id)).toEqual(["m-array", "m-empty", "m-hybrid", "m-invalid", "m-ops", "m-pure"]);

    const byId = new Map(bots.map((b) => [b.id, b]));
    expect(byId.get("m-pure")?.adapter).toBe("qq_official");
    expect(byId.get("m-pure")?.secret_json).toBe('{"clientSecretEnc":"enc"}');
    expect(JSON.parse(byId.get("m-pure")!.config_json)).toEqual({
      adapter: "qq_official",
      qqOfficial: { appId: "10001" },
      _legacyEntryPricing: { mode: "resource_group", targetId: "rg1" },
    });

    expect(byId.get("m-hybrid")?.adapter).toBe("koishi");
    expect(byId.get("m-hybrid")?.token_id).toBe("tok-1");
    expect(JSON.parse(byId.get("m-hybrid")!.config_json)).toEqual({
      tokenId: "tok-1",
      _legacyEntryPricing: { mode: "plan", targetId: "plan-1" },
    });

    for (const badId of ["m-empty", "m-invalid", "m-array"]) {
      const bot = byId.get(badId)!;
      expect(bot.adapter).toBe("koishi");
      expect(bot.token_id).toBeNull();
      expect(bot.secret_json).toBe("{}");
      expect(JSON.parse(bot.config_json)).toEqual({
        _legacyEntryPricing: { mode: "resource_group", targetId: null },
      });
    }

    // State migrated and legacy bot capabilities/state removed.
    expect(
      sqlite.query("SELECT bot_id, key, value_json FROM shop_bot_state ORDER BY bot_id, key").all(),
    ).toEqual([
      { bot_id: "m-hybrid", key: "qq_status", value_json: '{"connected":true}' },
      { bot_id: "m-pure", key: "observed_chats", value_json: '{"qqbot:g1":{"fetchedName":"Group 1"}}' },
    ]);
    expect(sqlite.query("SELECT device_id, capability FROM device_capabilities ORDER BY device_id, capability").all()).toEqual([
      { device_id: "m-hybrid", capability: "power" },
    ]);
    expect(sqlite.query("SELECT device_id, capability, key FROM device_state ORDER BY device_id, key").all()).toEqual([
      { device_id: "m-hybrid", capability: "power", key: "state" },
    ]);

    // Pure bot machines removed; hybrid and ops-linked machines kept.
    expect(sqlite.query("SELECT id FROM machines ORDER BY id").all()).toEqual([
      { id: "m-hybrid" },
      { id: "m-ops" },
    ]);

    // Pure bot references cleaned; kept machines preserve references.
    expect(sqlite.query("SELECT id, device_id FROM player_operations ORDER BY id").all()).toEqual([
      { id: "po-hybrid", device_id: "m-hybrid" },
      { id: "po-ops", device_id: "m-ops" },
      { id: "po-pure", device_id: null },
    ]);
    expect(sqlite.query("SELECT id, device_id, payload_json FROM shop_events ORDER BY id").all()).toEqual([
      { id: "ev-ops", device_id: "m-ops", payload_json: '{"kept":true}' },
      { id: "ev-pure", device_id: null, payload_json: '{"ok":true,"resourceName":"Pure QQ Bot"}' },
    ]);
    expect(sqlite.query("SELECT token_hash, machine_id FROM machine_tickets").all()).toEqual([]);

    // Trigger checks: import job becomes stale after shop_bots update, active export locks writes.
    sqlite.run(
      "INSERT INTO shop_data_jobs(id, shop_id, user_id, kind, status, header_json, created_at, expires_at) VALUES ('j1', 's1', 'u1', 'import', 'ready', '{}', ?, ?)",
      [NOW, FUTURE],
    );
    sqlite.run("UPDATE shop_bots SET name = 'Pure Renamed' WHERE id = 'm-pure'");
    expect(sqlite.query("SELECT status FROM shop_data_jobs WHERE id = 'j1'").get()).toEqual({ status: "stale" });

    sqlite.run(
      "INSERT INTO shop_data_exports(id, shop_id, scope, month, status, created_at, expires_at) VALUES ('e1', 's1', 'business', '2026-12', 'active', ?, ?)",
      [NOW, FUTURE],
    );
    expect(() => sqlite.run("UPDATE shop_bots SET name = 'Blocked' WHERE id = 'm-pure'")).toThrow(/SHOP_EXPORT_LOCKED/);
    sqlite.close();
  });

  it("backfills legacy bot rows on local SQLite initialization idempotently", () => {
    const sqlite = new Database(":memory:");
    initializeLocalDatabase(sqlite, "default");

    sqlite.run(
      "INSERT INTO users(id, role, created_at, updated_at) VALUES ('u1', 'user', ?, ?)",
      [NOW, NOW],
    );

    // Seed pre-20261207 legacy bot rows as an older local DB would contain.
    sqlite.run(
      `INSERT INTO machines(id, public_id, shop_id, name, enabled, resource_group_id, created_at, updated_at)
       VALUES ('bot-pure', 'pub-local-pure', 'default', 'Local Pure Bot', 1, 'default', ?, ?),
              ('bot-bad-json', 'pub-local-bad', 'default', 'Local Bad JSON Bot', 1, NULL, ?, ?),
              ('res-hybrid', 'pub-local-hybrid', 'default', 'Local Hybrid', 1, 'default', ?, ?)`,
      [NOW, NOW, NOW, NOW, NOW, NOW],
    );
    sqlite.run(
      `INSERT INTO device_capabilities(shop_id, device_id, capability, config_json, secret_json, created_at, updated_at)
       VALUES ('default', 'bot-pure', 'bot', '{"adapter":"qq_official","qqOfficial":{"appId":"app-local"}}', '{"s":1}', ?, ?),
              ('default', 'bot-bad-json', 'bot', 'not-json', '', ?, ?),
              ('default', 'res-hybrid', 'bot', '{"tokenId":"tok-local"}', '{}', ?, ?),
              ('default', 'res-hybrid', 'power', '{}', '{}', ?, ?)`,
      [NOW, NOW, NOW, NOW, NOW, NOW, NOW, NOW],
    );
    sqlite.run(
      `INSERT INTO device_state(shop_id, device_id, capability, key, value_json, authority, changed_at)
       VALUES ('default', 'bot-pure', 'bot', 'qq_groups', '[{"groupOpenId":"g1"}]', 'observed', ?),
              ('default', 'res-hybrid', 'power', 'state', '"off"', 'observed', ?)`,
      [NOW, NOW],
    );
    sqlite.run(
      `INSERT INTO player_operations(id, shop_id, user_id, kind, status, request_hash, device_id, created_at)
       VALUES ('po-local', 'default', 'u1', 'bot.login', 'completed', 'h1', 'bot-pure', ?)`,
      [NOW],
    );
    sqlite.run(
      `INSERT INTO shop_events(shop_id, id, device_id, capability, kind, name, origin, payload_json, occurred_at)
       VALUES ('default', 'ev-local', 'bot-pure', 'bot', 'signal', 'bot.command', 'bot', '{}', ?)`,
      [NOW],
    );
    sqlite.run(
      "INSERT INTO machine_tickets(id, machine_id, expires_at) VALUES ('tk-local', 'bot-pure', ?)",
      [FUTURE],
    );

    // First upgrade pass migrates everything and cleans legacy rows.
    initializeLocalDatabase(sqlite, "default");

    expect(sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(
      sqlite.query("SELECT id, adapter, token_id, secret_json FROM shop_bots ORDER BY id").all(),
    ).toEqual([
      { id: "bot-bad-json", adapter: "koishi", token_id: null, secret_json: "{}" },
      { id: "bot-pure", adapter: "qq_official", token_id: null, secret_json: '{"s":1}' },
      { id: "res-hybrid", adapter: "koishi", token_id: "tok-local", secret_json: "{}" },
    ]);
    expect(
      sqlite.query("SELECT bot_id, key, value_json FROM shop_bot_state ORDER BY bot_id, key").all(),
    ).toEqual([
      { bot_id: "bot-pure", key: "qq_groups", value_json: '[{"groupOpenId":"g1"}]' },
    ]);
    expect(
      sqlite.query("SELECT device_id, capability FROM device_capabilities ORDER BY device_id, capability").all(),
    ).toEqual([
      { device_id: "res-hybrid", capability: "power" },
    ]);
    expect(sqlite.query("SELECT id FROM machines ORDER BY id").all()).toEqual([
      { id: "res-hybrid" },
    ]);
    expect(sqlite.query("SELECT id, device_id FROM player_operations WHERE id = 'po-local'").get()).toEqual({
      id: "po-local",
      device_id: null,
    });
    expect(sqlite.query("SELECT id, device_id, payload_json FROM shop_events WHERE id = 'ev-local'").get()).toEqual({
      id: "ev-local",
      device_id: null,
      payload_json: '{"resourceName":"Local Pure Bot"}',
    });
    expect(sqlite.query("SELECT id FROM machine_tickets WHERE id = 'tk-local'").get()).toBeNull();

    // Second pass must remain completely idempotent.
    expect(() => initializeLocalDatabase(sqlite, "default")).not.toThrow();
    expect(sqlite.query("SELECT COUNT(*) AS n FROM shop_bots").get()).toEqual({ n: 3 });
    expect(sqlite.query("SELECT COUNT(*) AS n FROM shop_bot_state").get()).toEqual({ n: 1 });
    sqlite.close();
  });
});

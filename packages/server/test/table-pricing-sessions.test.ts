import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { Hono } from "hono";
import { splitD1MigrationStatements } from "@prism/storage-sql";
import { announcementKeyOf } from "@prism/core";
import type { AppBindings, Env } from "../src/bindings.js";
import { resourceSessionRouter, merchantResourceActionRouter } from "../src/routes/platform/resource-session.js";
import { clearShopDependenciesCache, getOrCreateShopDependencies } from "../src/middleware/tenant.js";
import { findShopByCode } from "../src/resources/shop-lookup.js";
import { createD1DatabaseFromSqlite } from "../src/local-server.js";
import { liveSeatsSql } from "../src/resources/capabilities/table-occupancy.js";
import { mintResourceTicket } from "../src/routes/platform/resource-ticket.js";
import { attachUser } from "../src/middleware/auth.js";
import { sha256 } from "../src/crypto.js";
import { errorResponse } from "../src/http-errors.js";

const NOW = new Date("2026-10-20T04:00:00.000Z").toISOString();

function plan(sqlite: Database, id: string, unitPriceCents: number, relations?: { requires?: string[]; conflicts?: string[] }, enabled = 1) {
  sqlite.run(
    `INSERT INTO pricing_configs(shop_id,id,kind,name,enabled,status,provider_json,created_at,updated_at)
     VALUES ('shop-1',?,'time.priority',?,?,'active',?,?,?)`,
    [id, id, enabled, JSON.stringify({
      id, timeZone: "UTC",
      rules: [{ id: `${id}-rule`, label: "全天", priority: 0, timeRange: { start: "00:00", end: "00:00" },
        pricing: { unitMinutes: 60, unitPrice: unitPriceCents, roundGraceMinutes: 0, priceCap: 100000 } }],
      ...(relations ? { relations: { requires: relations.requires ?? [], conflicts: relations.conflicts ?? [] } } : {}),
    }), NOW, NOW],
  );
}

async function fixture(tablePlan = "table-eight", waitingPlan?: string, startWhen?: "full" | "seated") {
  const sqlite = new Database(":memory:");
  const migrations = resolve(import.meta.dir, "../../../migrations");
  for (const name of readdirSync(migrations).filter((file) => file.endsWith(".sql")).sort())
    for (const statement of splitD1MigrationStatements(readFileSync(resolve(migrations, name), "utf8"))) sqlite.run(statement);

  sqlite.run("INSERT INTO users(id,role,created_at,updated_at) VALUES ('owner','user',?,?)", [NOW, NOW]);
  sqlite.run("INSERT INTO shops(id,public_id,name,latitude,longitude,radius_meters,created_by) VALUES ('shop-1','shop-code','Arcade',0,0,80,'owner')");
  sqlite.run(`INSERT INTO shop_billing_settings(shop_id,billing_enabled,auto_register,identity_binding_required)
    VALUES ('shop-1',1,1,0)`);
  // Every resource without a group of its own bills through the default group.
  sqlite.run("INSERT INTO resource_groups(shop_id,id,name,enabled,default_pricing_config_id,created_at,updated_at) VALUES ('shop-1','default','默认资源组',1,'normal-play',?,?)", [NOW, NOW]);
  plan(sqlite, "normal-play", 1300);
  plan(sqlite, "table-four", -200, { requires: ["normal-play"] });
  plan(sqlite, "table-eight", 200, { requires: ["normal-play"], conflicts: ["table-four"] });
  plan(sqlite, "switched-off", 100, {}, 0);
  plan(sqlite, "table-broken", 200, { requires: ["switched-off"] });
  // Waiting for a table is free; playing bills on top of base play and ends the wait.
  plan(sqlite, "table-wait", 0);
  plan(sqlite, "table-play", 200, { requires: ["normal-play"], conflicts: ["table-wait"] });
  // A table can also bill a fixed charge, once per game.
  sqlite.run(
    `INSERT INTO pricing_configs(shop_id,id,kind,name,enabled,status,provider_json,created_at,updated_at)
     VALUES ('shop-1','table-ticket','charge.fixed','table-ticket',1,'active',?,?,?)`,
    [JSON.stringify({ id: "table-ticket", label: "一局", amount: 15 }), NOW, NOW],
  );
  sqlite.run("INSERT INTO machines(id,public_id,shop_id,name,hinata_url_encrypted,capacity) VALUES ('table-1','t1','shop-1','桌游 A 桌','',2)");
  sqlite.run(
    `INSERT INTO device_capabilities(shop_id,device_id,capability,config_json,secret_json,created_at,updated_at)
     VALUES ('shop-1','table-1','table',?,'{}',?,?)`,
    [JSON.stringify({ pricingConfigIds: [tablePlan], ...(startWhen ? { startWhen } : {}) }), NOW, NOW],
  );
  // The table's own plan is what a seat bills while the table waits to fill.
  if (waitingPlan) sqlite.run("UPDATE machines SET pricing_config_override_id=? WHERE id='table-1'", [waitingPlan]);

  for (const n of [1, 2, 3]) {
    sqlite.run("INSERT INTO users(id,role,created_at,updated_at) VALUES (?,'user',?,?)", [`user-${n}`, NOW, NOW]);
    sqlite.run("INSERT INTO players(shop_id,id,status,created_at) VALUES ('shop-1',?,'active',?)", [`p${n}`, NOW]);
    sqlite.run("INSERT INTO player_identities (shop_id, subject, player_id, created_at, provider) VALUES ('shop-1',?,?,?, 'web-account')", [`user-${n}`, `p${n}`, NOW]);
    sqlite.run("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES (?,?,?,?)",
      [`auth-${n}`, `user-${n}`, await sha256(`token-${n}`), new Date(Date.now() + 86_400_000).toISOString()]);
  }

  const env = { DB: createD1DatabaseFromSqlite(sqlite), SESSION_SECRET: "session-secret", URL_ENCRYPTION_KEY: "unit-test-key" } as unknown as Env;
  const app = new Hono<AppBindings>();
  app.onError((err, c) => errorResponse(c, err, "test"));
  app.use("*", attachUser);
  app.route("/api/v1/devices", resourceSessionRouter);
  app.route("/api/v1/merchant", merchantResourceActionRouter);
  const { ticket } = await mintResourceTicket(env.SESSION_SECRET, "shop-code", "t1");

  const shop = (await findShopByCode(env.DB, "shop-code"))!;
  const deps = () => getOrCreateShopDependencies(env.DB, shop, env.URL_ENCRYPTION_KEY, env);
  // Entry names its plan, as a staff start does; there is no default plan.
  const enter = (playerId: string) => deps().playerCommands.startSession({ playerId, pricingConfigIds: ["normal-play"] });
  /** What confirming on the table's page does. */
  const confirmTable = (playerId: string) => deps().resourceBilling.activate({ resourceId: "table-1", playerId });
  const state = async (player: number, targetTicket = ticket) => {
    const response = await app.fetch(new Request(`https://prism.test/api/v1/devices/session/state?ticket=${encodeURIComponent(targetTicket)}&includePower=0&includeClimate=0`, {
      headers: { authorization: `Bearer token-${player}` },
    }), env);
    return await response.json() as any;
  };
  const gate = async (player: number) => (await state(player)).gate;
  const addTable = async (id: string, gamePlan = tablePlan, waitPlan = waitingPlan, capacity = 2) => {
    sqlite.run("INSERT INTO machines(id,public_id,shop_id,name,hinata_url_encrypted,capacity,pricing_config_override_id) VALUES (?,?,'shop-1',?,'',?,?)", [id,id,id,capacity,waitPlan ?? null]);
    sqlite.run("INSERT INTO device_capabilities(shop_id,device_id,capability,config_json,secret_json,created_at,updated_at) VALUES ('shop-1',?,'table',?,'{}',?,?)", [id,JSON.stringify({pricingConfigIds:[gamePlan]}),NOW,NOW]);
    return (await mintResourceTicket(env.SESSION_SECRET, "shop-code", id)).ticket;
  };
  const staff = async (action: string, playerId: string, user = 3, table = "table-1") => {
    const response = await app.fetch(new Request(`https://prism.test/api/v1/merchant/machines/${table}/actions`, {
      method: "POST", headers: { authorization: `Bearer token-${user}`, "content-type": "application/json" },
      body: JSON.stringify({action, playerId, operationId: crypto.randomUUID()}),
    }), env);
    return {status: response.status, body: await response.json() as any};
  };
  const act = async (action: string, player: number, targetTicket = ticket, extra: Record<string, unknown> = {}) => {
    const response = await app.fetch(new Request("https://prism.test/api/v1/devices/session/actions", {
      method: "POST",
      headers: { authorization: `Bearer token-${player}`, "content-type": "application/json" },
      body: JSON.stringify({ ticket: targetTicket, action, operationId: crypto.randomUUID(), ...extra }),
    }), env);
    return { status: response.status, body: await response.json() as any };
  };
  const active = (playerId: string) => (sqlite.query(
    "SELECT json_extract(pricing_config_ids_json,'$[0]') AS plan, started_at AS startedAt FROM sessions WHERE player_id=? AND status='active' ORDER BY plan",
  ).all(playerId) as { plan: string; startedAt: string }[]);
  // Who is seated, as every reader takes it: a seat lasts as long as the session it is on.
  const seats = () => (sqlite.query(`SELECT ts.player_id AS player FROM (${liveSeatsSql}) ts ORDER BY ts.player_id`).all() as { player: string }[]).map((row) => row.player);
  const preview = (playerId: string) => deps().playerCheckoutCommands.previewCheckout({ playerId });
  return { sqlite, env, shop, deps, ticket, state, addTable, staff, enter, confirmTable, gate, act, active, seats, preview };
}

describe("table seating through the pricing session orchestrator", () => {
  beforeEach(() => clearShopDependenciesCache());
  afterEach(() => clearShopDependenciesCache());

  it("bills the table plan for everyone once the table fills, on top of their running base play", async () => {
    const { enter, act, active } = await fixture();
    await enter("p1");
    await enter("p2");
    const baseStarted = active("p1")[0]!.startedAt;

    expect((await act("table.join", 1)).status).toBe(200);
    expect(active("p1").map((s) => s.plan)).toEqual(["normal-play"]);

    expect((await act("table.join", 2)).status).toBe(200);
    expect(active("p1").map((s) => s.plan)).toEqual(["normal-play", "table-eight"]);
    expect(active("p2").map((s) => s.plan)).toEqual(["normal-play", "table-eight"]);
    expect(active("p1").find((s) => s.plan === "normal-play")!.startedAt).toBe(baseStarted);
    expect(active("p1").find((s) => s.plan === "table-eight")!.startedAt)
      .toBe(active("p2").find((s) => s.plan === "table-eight")!.startedAt);
  });

  it("tells the shop's bots only about the player who moved, not everyone at the table", async () => {
    const { sqlite, enter, act } = await fixture();
    await enter("p1");
    await enter("p2");
    await act("table.join", 1);
    await act("table.join", 2);
    await act("table.leave", 1);

    const heard = (sqlite.query("SELECT player_id, payload_json FROM shop_events WHERE name='seat.changed' ORDER BY rowid").all() as Array<{ player_id: string; payload_json: string }>)
      .flatMap((row) => {
        const key = announcementKeyOf({ type: "seat.changed", payload: JSON.parse(row.payload_json) });
        return key ? [[key, row.player_id]] : [];
      });
    expect(heard).toEqual([["seat.joined", "p1"], ["seat.joined", "p2"], ["seat.left", "p1"]]);
  });

  it("bills a table whose plan is a fixed charge once for each player", async () => {
    const { enter, act, active, preview } = await fixture("table-ticket");
    await enter("p1");
    await enter("p2");
    expect((await act("table.join", 1)).status).toBe(200);
    expect((await act("table.join", 2)).status).toBe(200);
    expect(active("p1").map((s) => s.plan)).toEqual(["normal-play", "table-ticket"]);
    expect(active("p2").map((s) => s.plan)).toEqual(["normal-play", "table-ticket"]);
    const charges = (await preview("p1")).chargeItems.filter((item) => item.source === "table-ticket");
    expect(charges.map((item) => item.label)).toEqual(["一局"]);
    expect(Number(charges[0]!.amount)).toBeGreaterThan(0);
  });

  it("stops only the leaver's table plan and keeps base play running", async () => {
    const { sqlite, enter, act, active, seats } = await fixture();
    await enter("p1");
    await enter("p2");
    await act("table.join", 1);
    await act("table.join", 2);

    expect((await act("table.leave", 1)).status).toBe(200);
    expect(active("p1").map((s) => s.plan)).toEqual(["normal-play"]);
    expect(active("p2").map((s) => s.plan)).toEqual(["normal-play", "table-eight"]);
    expect(seats()).toEqual(["p2"]);
    expect(sqlite.query("SELECT payment_status AS paid FROM sessions WHERE player_id='p1' AND status='closed'").all())
      .toEqual([{ paid: "unpaid" }]);

  });

  it("starts a later joiner at once while the table is already playing", async () => {
    const { enter, act, active } = await fixture();
    for (const p of ["p1", "p2", "p3"]) await enter(p);
    await act("table.join", 1);
    await act("table.join", 2);
    await act("table.leave", 2);

    expect((await act("table.join", 3)).status).toBe(200);
    expect(active("p3").map((s) => s.plan)).toEqual(["normal-play", "table-eight"]);
  });

  it("frees the seat when a switch ends the table plan", async () => {
    const { sqlite, enter, act, active, seats } = await fixture();
    await enter("p1");
    await enter("p2");
    await act("table.join", 1);
    await act("table.join", 2);
    // table-four conflicts with the table's table-eight.
    const db = createD1DatabaseFromSqlite(sqlite);
    const shop = (await findShopByCode(db, "shop-code"))!;
    await getOrCreateShopDependencies(db, shop).pricingSessions.activate({ playerId: "p1", pricingConfigId: "table-four" });

    expect(active("p1").map((s) => s.plan)).toEqual(["normal-play", "table-four"]);
    expect(seats()).toEqual(["p2"]);
  });

  /** What each event says it changed: `[name, player, effect records]`, with sessions named by their plan. */
  const recorded = (sqlite: Database) => (sqlite.query(
    "SELECT name, player_id AS player, effects_json AS effects FROM shop_events WHERE capability='shop' ORDER BY rowid",
  ).all() as { name: string; player: string; effects: string | null }[]).map((row) => [row.name, row.player,
    (JSON.parse(row.effects ?? "[]") as Array<Record<string, string | null>>).map((effect) => effect.kind === "visit" ? `${effect.change} ${effect.planId}`
      : effect.kind === "seat" ? `seat ${effect.resourceId ?? "-"}${effect.leftResourceId ? ` from ${effect.leftResourceId}` : ""}` : effect.kind)]);

  it("records on a table move's events every session and seat it changes, for each player", async () => {
    const { sqlite, enter, act } = await fixture("table-play", "table-wait");
    await enter("p1");
    await enter("p2");
    await act("table.join", 1, undefined, { consent: true });
    await act("table.join", 2, undefined, { consent: true });
    await act("table.leave", 1);

    expect(recorded(sqlite)).toEqual([
      ["session.started", "p1", ["opened normal-play"]],
      ["session.started", "p2", ["opened normal-play"]],
      ["seat.changed", "p1", ["opened table-wait", "seat table-1"]],
      // The table fills: whoever waited starts playing on the same move that seats the newcomer.
      ["seat.changed", "p1", ["closed table-wait", "opened table-play", "seat table-1"]],
      ["seat.changed", "p2", ["opened table-play", "seat table-1"]],
      // The other player is told to look again, and nothing of theirs changed.
      ["seat.changed", "p1", ["closed table-play", "seat - from table-1"]],
      ["seat.changed", "p2", []],
    ]);
  });

  it("commits none of a table move when any part of it cannot be written", async () => {
    const { sqlite, enter, act, active, seats } = await fixture();
    await enter("p1");
    await enter("p2");
    await act("table.join", 1);
    const before = recorded(sqlite);
    // The second seat of the move is refused by the database, after the billing of both is written.
    sqlite.run("CREATE TRIGGER refuse_seat BEFORE INSERT ON table_seats WHEN NEW.player_id='p2' BEGIN SELECT RAISE(ABORT, 'seat refused'); END");

    expect((await act("table.join", 2)).status).toBeGreaterThanOrEqual(400);
    expect(recorded(sqlite)).toEqual(before);
    expect(active("p1").map((s) => s.plan)).toEqual(["normal-play"]);
    expect(active("p2").map((s) => s.plan)).toEqual(["normal-play"]);
    expect(seats()).toEqual(["p1"]);
  });

  it("records the sessions a switch or a stop ends, not only the one asked for", async () => {
    const { sqlite, deps, enter, active } = await fixture();
    await enter("p1");
    await deps().resourceBilling.activate({ playerId: "p1", pricingConfigId: "table-four" });
    await deps().resourceBilling.activate({ playerId: "p1", pricingConfigId: "table-eight" });
    // Stopping base play stops what requires it.
    const base = sqlite.query("SELECT id FROM sessions WHERE player_id='p1' AND status='active' AND json_extract(pricing_config_ids_json,'$[0]')='normal-play'").get() as { id: string };
    await deps().playerCheckoutCommands.stopSession({ playerId: "p1", sessionId: base.id });

    expect(active("p1")).toEqual([]);
    expect(recorded(sqlite)).toEqual([
      ["session.started", "p1", ["opened normal-play"]],
      ["session.started", "p1", ["opened table-four"]],
      ["session.started", "p1", ["closed table-four", "opened table-eight"]],
      ["session.stopped", "p1", ["closed table-eight", "closed normal-play"]],
    ]);
  });

  it("settles a checkout as one event, or changes nothing when the bill cannot be written", async () => {
    const { sqlite, deps, enter, active } = await fixture();
    await enter("p1");
    sqlite.run("INSERT INTO asset_definitions(shop_id,type,code,name,stackable,status) VALUES ('shop-1','currency','paid','余额',1,'active')");
    sqlite.run("INSERT INTO asset_holdings(shop_id,id,player_id,asset_type,asset_code,quantity) VALUES ('shop-1','h1','p1','currency','paid',100000)");
    const rows = (table: string) => (sqlite.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    const wallet = () => (sqlite.query("SELECT quantity FROM asset_holdings WHERE player_id='p1'").get() as { quantity: number }).quantity;
    sqlite.run("CREATE TRIGGER refuse_bill BEFORE INSERT ON settlements BEGIN SELECT RAISE(ABORT, 'bill refused'); END");

    await expect(deps().playerCheckoutCommands.checkout({ playerId: "p1" })).rejects.toThrow("bill refused");
    expect(active("p1").map((s) => s.plan)).toEqual(["normal-play"]);
    expect([rows("player_checkouts"), rows("settlements"), wallet()]).toEqual([0, 0, 100000]);
    expect(recorded(sqlite).map(([name]) => name)).toEqual(["session.started"]);

    sqlite.run("DROP TRIGGER refuse_bill");
    await deps().playerCheckoutCommands.checkout({ playerId: "p1" });
    expect([rows("player_checkouts"), rows("settlements")]).toEqual([1, 1]);
    expect(recorded(sqlite).at(-1)).toEqual(["checkout.settled", "p1", ["closed normal-play", "paid normal-play", "bill"]]);
    expect(sqlite.query("SELECT status, payment_status AS paid FROM sessions WHERE player_id='p1'").all()).toEqual([{ status: "closed", paid: "paid" }]);
  });

  it("still requires an entry before seating", async () => {
    const { act, seats } = await fixture();
    const refused = await act("table.join", 1);
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe("CHECKIN_REQUIRED");
    expect(seats()).toEqual([]);
  });

  it("does not seat a newcomer when the table cannot bill everyone", async () => {
    const { enter, act, active, seats } = await fixture("table-broken");
    await enter("p1");
    await enter("p2");
    await act("table.join", 1);

    const refused = await act("table.join", 2);
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.body.error.code).toBe("PRICING_REQUIREMENT_UNAVAILABLE");
    expect(seats()).toEqual(["p1"]);
    expect(active("p1").map((s) => s.plan)).toEqual(["normal-play"]);
    expect(active("p2").map((s) => s.plan)).toEqual(["normal-play"]);
  });
});

describe("a table seat that waits on its own plan", () => {
  beforeEach(() => clearShopDependenciesCache());
  afterEach(() => clearShopDependenciesCache());

  it("switches everyone from waiting to playing when the table fills, keeping the seat and anyone's running base play", async () => {
    const { enter, confirmTable, gate, act, active, seats } = await fixture("table-play", "table-wait");
    // P1 only waits; P2 plays music meanwhile.
    await confirmTable("p1");
    await enter("p2");
    await confirmTable("p2");
    const baseStarted = active("p2").find((s) => s.plan === "normal-play")!.startedAt;
    expect((await act("table.join", 1)).status).toBe(200);
    expect(active("p1").map((s) => s.plan)).toEqual(["table-wait"]);

    expect((await act("table.join", 2)).status).toBe(200);
    expect(active("p1").map((s) => s.plan)).toEqual(["normal-play", "table-play"]);
    expect(active("p2").map((s) => s.plan)).toEqual(["normal-play", "table-play"]);
    expect(active("p2").find((s) => s.plan === "normal-play")!.startedAt).toBe(baseStarted);
    // The waiting session ended with the switch, but the seats follow the table plan.
    expect(seats()).toEqual(["p1", "p2"]);
    // Sitting at a playing table counts as using it: no confirmation that would switch back.
    expect(await gate(1)).toBe("ready");

    // Getting up ends the table plan only; base play keeps billing until checkout.
    const left = await act("table.leave", 1);
    expect(left.status).toBe(200);
    expect(left.body.billing).toEqual({ remaining: ["normal-play"] });
    expect(active("p1").map((s) => s.plan)).toEqual(["normal-play"]);
    expect(seats()).toEqual(["p2"]);
  });

  it("has no wait on a table that starts on sitting down: each player plays from their seat", async () => {
    const { confirmTable, act, active, seats } = await fixture("table-play", "table-wait", "seated");
    await confirmTable("p1");
    expect((await act("table.join", 1)).status).toBe(200);
    // Alone at a two-seat table, yet on the game plan at once.
    expect(active("p1").map((s) => s.plan)).toEqual(["normal-play", "table-play"]);
    expect(seats()).toEqual(["p1"]);
  });

  it("ends the waiting session started for the table when its player gets up before the table fills", async () => {
    const { confirmTable, act, active, seats } = await fixture("table-play", "table-wait");
    await confirmTable("p1");
    await act("table.join", 1);
    expect((await act("table.leave", 1)).status).toBe(200);
    expect(active("p1")).toEqual([]);
    expect(seats()).toEqual([]);
  });

  it("does not pin the resource group on a waiting session of a table with its own plan", async () => {
    const { sqlite, act, active } = await fixture("table-play", "table-wait");
    expect((await act("table.join", 1, undefined, { consent: true })).status).toBe(200);
    expect(active("p1").map((s) => s.plan)).toEqual(["table-wait"]);
    const metadata = JSON.parse((sqlite.query("SELECT metadata_json AS m FROM sessions WHERE player_id='p1' AND status='active'").get() as { m: string }).m);
    expect(metadata).toMatchObject({ resourceId: "table-1", resourcePricingConfigId: "table-wait" });
    expect(metadata.resourceGroupId).toBeUndefined();
  });

  it("pins the resource group on a waiting session of a table that follows the group's plan", async () => {
    const { sqlite, act, active } = await fixture("table-play");
    expect((await act("table.join", 1, undefined, { consent: true })).status).toBe(200);
    expect(active("p1").map((s) => s.plan)).toEqual(["normal-play"]);
    const metadata = JSON.parse((sqlite.query("SELECT metadata_json AS m FROM sessions WHERE player_id='p1' AND status='active'").get() as { m: string }).m);
    expect(metadata).toMatchObject({ resourceId: "table-1", resourceGroupId: "default", resourcePricingConfigId: "normal-play" });
  });

  it("keeps a plan the player was already billing elsewhere when they get up from a waiting table", async () => {
    const { enter, act, active } = await fixture();
    await enter("p1");
    await act("table.join", 1);
    expect((await act("table.leave", 1)).status).toBe(200);
    expect(active("p1").map((s) => s.plan)).toEqual(["normal-play"]);
  });
});


describe("moving tables and staff seating", () => {
  beforeEach(() => clearShopDependenciesCache());
  afterEach(() => clearShopDependenciesCache());

  it("moves a playing seat with the same plan without restarting any clock", async () => {
    const f = await fixture();
    await f.enter("p1"); await f.enter("p2");
    await f.act("table.join", 1); await f.act("table.join", 2);
    const before = f.sqlite.query("SELECT id,started_at FROM sessions WHERE player_id='p1' AND status='active' ORDER BY id").all();
    const target = await f.addTable("table-2");
    const moved = await f.act("table.join", 1, target);
    expect(moved.status).toBe(200);
    expect(moved.body.movedFrom.id).toBe("table-1");
    expect(moved.body.table.seats[0].playing).toBe(true);
    expect(f.sqlite.query("SELECT machine_id FROM table_seats WHERE player_id='p1'").get()).toEqual({machine_id:"table-2"});
    expect(f.sqlite.query("SELECT id,started_at FROM sessions WHERE player_id='p1' AND status='active' ORDER BY id").all()).toEqual(before);
    expect((await f.act("table.join", 1, target)).body.alreadySeated).toBe(true);
    expect(f.active("p2").map(s => s.plan)).toEqual(["normal-play", "table-eight"]);
  });

  it("switches conflicting table plans and preserves shared requirements", async () => {
    const f = await fixture();
    await f.enter("p1"); await f.enter("p2");
    await f.act("table.join", 1); await f.act("table.join", 2);
    const base = f.active("p1").find(s => s.plan === "normal-play")!;
    const target = await f.addTable("table-2", "table-four", undefined, 1);
    expect((await f.act("table.join", 1, target)).status).toBe(200);
    expect(f.active("p1")).toEqual([base, {plan:"table-four", startedAt:expect.any(String)}]);
    expect(f.seats()).toEqual(["p1","p2"]);
  });

  it("keeps an original table plan when the destination plan requires it", async () => {
    const f = await fixture();
    plan(f.sqlite,"linked-game",100,{requires:["table-eight"]});
    const target = await f.addTable("table-2","linked-game");
    for (const p of ["p1","p2","p3"]) await f.enter(p);
    await f.act("table.join",1); await f.act("table.join",2);
    await f.act("table.join",3,target);
    const originalGame = f.active("p1").find(s=>s.plan === "table-eight");
    expect((await f.act("table.join",1,target)).status).toBe(200);
    expect(f.active("p1").map(s=>s.plan)).toEqual(["linked-game","normal-play","table-eight"]);
    expect(f.active("p1").find(s=>s.plan === "table-eight")).toEqual(originalGame);
  });

  it("keeps the original table and billing if the target is full or unavailable", async () => {
    const f = await fixture();
    for (const p of ["p1","p2","p3"]) await f.enter(p);
    await f.act("table.join",1); await f.act("table.join",2);
    const full = await f.addTable("full", "table-four", undefined, 1);
    await f.act("table.join",3,full);
    const before = f.active("p1");
    expect((await f.act("table.join",1,full)).body.error.code).toBe("TABLE_FULL");
    const broken = await f.addTable("broken", "table-broken", undefined, 1);
    expect((await f.act("table.join",1,broken)).body.error.code).toBe("PRICING_REQUIREMENT_UNAVAILABLE");
    expect(f.active("p1")).toEqual(before);
    expect(f.sqlite.query("SELECT machine_id FROM table_seats WHERE player_id='p1'").get()).toEqual({machine_id:"table-1"});
  });

  it("rolls back billing and seats together when the final seat write fails", async () => {
    const f = await fixture();
    await f.enter("p1"); await f.enter("p2");
    await f.act("table.join",1); await f.act("table.join",2);
    const target = await f.addTable("table-2", "table-four", undefined, 1);
    const before = f.sqlite.query("SELECT id,status FROM sessions ORDER BY id").all();
    f.sqlite.run("CREATE TRIGGER fail_seat BEFORE INSERT ON table_seats WHEN NEW.machine_id='table-2' BEGIN SELECT RAISE(ABORT,'seat write failed'); END");
    expect((await f.act("table.join",1,target)).status).toBe(500);
    expect(f.sqlite.query("SELECT id,status FROM sessions ORDER BY id").all()).toEqual(before);
    expect(f.sqlite.query("SELECT machine_id FROM table_seats WHERE player_id='p1'").get()).toEqual({machine_id:"table-1"});
  });

  it("moves an owned waiting plan and releases it on leaving the new table", async () => {
    const f = await fixture("table-play", "table-wait");
    const target = await f.addTable("table-2");
    expect((await f.act("table.join",1,f.ticket,{consent:true})).status).toBe(200);
    const before = f.active("p1");
    expect((await f.act("table.join",1,target)).status).toBe(200);
    expect(f.active("p1")).toEqual(before);
    expect((await f.act("table.leave",1,target)).status).toBe(200);
    expect(f.active("p1")).toEqual([]);
  });

  it("repeats joining a playing table even after its conflicting wait ended", async () => {
    const f = await fixture("table-play", "table-wait");
    await f.act("table.join",1,f.ticket,{consent:true});
    await f.act("table.join",2,f.ticket,{consent:true});
    const before = f.active("p1");
    expect((await f.act("table.join",1)).body.alreadySeated).toBe(true);
    expect(f.active("p1")).toEqual(before);
  });

  it("uses the player's pinned release even after a current plan is disabled", async () => {
    const f = await fixture();
    await f.enter("p1"); await f.enter("p2");
    f.sqlite.run("UPDATE pricing_configs SET enabled=0 WHERE id='table-eight'");
    await f.act("table.join",1);
    expect((await f.act("table.join",2)).status).toBe(200);
    expect(f.active("p1").map(s=>s.plan)).toEqual(["normal-play","table-eight"]);
  });

  it("previews the destination game and old plan release, then confirms the move atomically", async () => {
    const f = await fixture();
    await f.enter("p1"); await f.enter("p2");
    await f.act("table.join",1); await f.act("table.join",2);
    const target = await f.addTable("table-2", "table-four", "table-wait", 1);
    const preview = await f.state(1,target);
    expect(preview.gate).toBe("entry");
    expect(preview.billing.preview.pricingConfigId).toBe("table-four");
    expect(preview.billing.preview.stopped.map((s:any)=>s.planId)).toEqual(["table-eight"]);
    expect(preview.billing.rules.plans[0].config.id).toBe("table-four");
    const stale = await f.act("table.join",1,target,{consent:true,expectedRevision:"old"});
    expect(stale.body.error.code).toBe("PRICING_STATE_REVISION_MISMATCH");
    expect(f.sqlite.query("SELECT machine_id FROM table_seats WHERE player_id='p1'").get()).toEqual({machine_id:"table-1"});
    const moved = await f.act("table.join",1,target,{consent:true,expectedRevision:preview.billing.preview.revision});
    expect(moved.status).toBe(200);
    expect(f.active("p1").map(s=>s.plan)).toEqual(["normal-play","table-four"]);
    expect(f.active("p1").some(s=>s.plan === "table-wait")).toBe(false);
  });

  it("requires a new confirmation when other seats change waiting into game billing", async () => {
    const f = await fixture("table-play", "table-wait");
    const preview = (await f.state(1)).billing.preview;
    expect(preview.pricingConfigId).toBe("table-wait");
    await f.act("table.join",2,f.ticket,{consent:true});
    const refused = await f.act("table.join",1,f.ticket,{consent:true,expectedRevision:preview.revision});
    expect(refused.body.error.code).toBe("PRICING_STATE_REVISION_MISMATCH");
    expect(f.seats()).toEqual(["p2"]);
    expect(f.active("p1")).toEqual([]);
    const current = (await f.state(1)).billing.preview;
    expect(current.pricingConfigId).toBe("table-play");
    expect((await f.act("table.join",1,f.ticket,{consent:true,expectedRevision:current.revision})).status).toBe(200);
  });

  it("serializes simultaneous claims to the last seat", async () => {
    const f = await fixture();
    for (const p of ["p1","p2","p3"]) await f.enter(p);
    await f.act("table.join",1);
    const results = await Promise.all([f.act("table.join",2),f.act("table.join",3)]);
    expect(results.map(r=>r.status).sort()).toEqual([200,409]);
    expect(f.seats()).toHaveLength(2);
    expect(f.sqlite.query("SELECT count(*) AS n FROM sessions WHERE status='active' AND json_extract(pricing_config_ids_json,'$[0]')='table-eight'").get()).toEqual({n:2});
  });

  it("does not partly start a table when a later player's pinned release cannot start its game", async () => {
    const f = await fixture("table-broken");
    await f.enter("p2"); // P2's release still has the disabled requirement.
    f.sqlite.run("UPDATE pricing_configs SET enabled=1 WHERE id='switched-off'");
    await f.enter("p1"); // P1's newer release can bill this table.
    await f.act("table.join",1);
    const before = f.sqlite.query("SELECT id,status FROM sessions ORDER BY id").all();
    expect((await f.act("table.join",2)).body.error.code).toBe("PRICING_REQUIREMENT_UNAVAILABLE");
    expect(f.sqlite.query("SELECT id,status FROM sessions ORDER BY id").all()).toEqual(before);
    expect(f.seats()).toEqual(["p1"]);
  });

  it("uses the shop timezone when an old plan has no provider timezone", async () => {
    const f = await fixture();
    const now = new Date();
    const utc = now.getUTCHours()*60 + now.getUTCMinutes();
    const text = (m:number) => `${String(Math.floor(m/60)).padStart(2,"0")}:${String(m%60).padStart(2,"0")}`;
    // A one-hour window around Tokyo now, which is nine hours away from UTC now.
    const start = (utc + 9*60 - 5 + 1440)%1440;
    const provider = {id:"table-eight",rules:[{id:"local",label:"local",priority:0,timeRange:{start:text(start),end:text((start+60)%1440)},pricing:{unitMinutes:60,unitPrice:200,roundGraceMinutes:0,priceCap:100000}}]};
    f.sqlite.run("INSERT INTO app_settings(shop_id,key,value_json,updated_at) VALUES ('shop-1','store.profile',?,?)", [JSON.stringify({timeZone:"Asia/Tokyo"}),NOW]);
    f.shop.time_zone = "Asia/Tokyo";
    f.sqlite.run("UPDATE pricing_configs SET provider_json=? WHERE id='table-eight'",[JSON.stringify(provider)]);
    clearShopDependenciesCache();
    await f.enter("p1"); await f.enter("p2");
    await f.act("table.join",1);
    expect((await f.act("table.join",2)).status).toBe(200);
  });

  it("allows staff to seat and unseat a player who has not entered, but denies other players", async () => {
    const f = await fixture("table-play", "table-wait");
    expect((await f.staff("table.seat","p1")).status).toBe(403);
    f.sqlite.run("INSERT INTO shop_members(shop_id,user_id,role,created_at) VALUES ('shop-1','user-3','owner',?)",[NOW]);
    expect((await f.staff("table.seat","p1")).status).toBe(200);
    expect(f.active("p1").map(s=>s.plan)).toEqual(["table-wait"]);
    const target = await f.addTable("table-2", "table-four", "normal-play", 1);
    expect((await f.staff("table.seat","p1",3,"table-2")).status).toBe(200);
    expect(f.active("p1").map(s=>s.plan)).toEqual(["normal-play","table-four"]);
    expect((await f.staff("table.unseat","p1",3,"table-2")).status).toBe(200);
    expect(f.seats()).toEqual([]);
    f.sqlite.run("UPDATE players SET status='disabled' WHERE id='p1'");
    expect((await f.staff("table.seat","p1")).body.error.code).toBe("PLAYER_DISABLED");
  });
});

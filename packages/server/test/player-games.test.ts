import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { splitD1MigrationStatements } from "@prism/storage-sql";
import { walkPageBlocks, type Page, type PageButton } from "@prism/page-protocol";
import { createApp } from "../src/app.js";
import { createD1DatabaseFromSqlite } from "../src/local-server.js";
import { clearShopDependenciesCache } from "../src/middleware/tenant.js";
import { sha256 } from "../src/crypto.js";
import { mintResourceTicket } from "../src/routes/platform/resource-ticket.js";
import type { Env } from "../src/bindings.js";

const NOW = new Date().toISOString();
const TOKEN = "player-token";
const SECRET = "session-secret";

const PROGRAMS = [
  { name: "maimai", path: "C:\\maimai.bat", title: "舞萌 DX", access: { mode: "everyone" } },
  { name: "chat", path: "C:\\chat.bat", title: "中文输入游戏", controls: "text", access: { mode: "everyone" } },
  { name: "vip", path: "C:\\vip.bat", title: "会员游戏", controls: "cabinet", access: { mode: "groups", groupIds: ["member"] } },
  { name: "secret", path: "C:\\secret.bat", title: "活动游戏", controls: "text" },
];

/** A shop with one billed cabinet that has an IO and a launcher; `u1` is its player and owner. */
async function fixture(programs: unknown[] = PROGRAMS) {
  const sqlite = new Database(":memory:");
  const migrations = resolve(import.meta.dir, "../../../migrations");
  for (const name of readdirSync(migrations).filter((file) => file.endsWith(".sql")).sort())
    for (const sql of splitD1MigrationStatements(readFileSync(resolve(migrations, name), "utf8"))) sqlite.run(sql);
  sqlite.run("PRAGMA foreign_keys=OFF");
  sqlite.run("INSERT INTO users(id,role,created_at,updated_at) VALUES ('u1','user',?,?)", [NOW, NOW]);
  sqlite.run("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES ('auth','u1',?,?)",
    [await sha256(TOKEN), new Date(Date.now() + 86_400_000).toISOString()]);
  sqlite.run("INSERT INTO shops(id,public_id,name,latitude,longitude,radius_meters,created_by) VALUES ('shop','shop-code','Arcade',0,0,80,'u1')");
  sqlite.run("INSERT INTO shop_members(shop_id,user_id,role) VALUES ('shop','u1','owner')");
  sqlite.run("INSERT INTO shop_billing_settings(shop_id,billing_enabled,auto_register,identity_binding_required) VALUES ('shop',1,1,0)");
  sqlite.run("INSERT INTO players(shop_id,id,display_name,status,created_at) VALUES ('shop','p1','一号','active',?)", [NOW]);
  sqlite.run("INSERT INTO player_identities (shop_id, subject, player_id, created_at, provider) VALUES ('shop','u1','p1',?, 'web-account')", [NOW]);
  for (const [type, code, name] of [["pass", "month", "月卡"], ["pass", "year", "年卡"]])
    sqlite.run("INSERT INTO asset_definitions(shop_id,type,code,name,stackable,status,metadata_json) VALUES ('shop',?,?,?,1,'active',?)",
      [type!, code!, name!, code === "year" ? JSON.stringify({ hiddenFromPlayer: true }) : null]);
  sqlite.run(
    `INSERT INTO pricing_configs(shop_id,id,kind,name,enabled,status,provider_json,created_at,updated_at)
     VALUES ('shop','plan','time.priority','畅玩',1,'active',?,?,?)`,
    [JSON.stringify({ id: "plan", timeZone: "UTC", rules: [{ id: "all", label: "全天", priority: 0, timeRange: { start: "00:00", end: "00:00" },
      pricing: { unitMinutes: 60, unitPrice: 100, roundGraceMinutes: 0, priceCap: 100000 } }] }), NOW, NOW],
  );
  sqlite.run("INSERT INTO resource_groups(shop_id,id,name,enabled,default_pricing_config_id,created_at,updated_at) VALUES ('shop','default','默认',1,'plan',?,?)", [NOW, NOW]);
  sqlite.run("INSERT INTO machines(id,public_id,shop_id,name,hinata_url_encrypted) VALUES ('cab','cab-pub','shop','游戏机 01','')");
  sqlite.run(
    `INSERT INTO shop_nodes(shop_id,id,kind,name,enabled,channel,credential_hash,config_json,created_at,updated_at)
     VALUES ('shop','ln','launcher','Launcher',1,'ln_channel','hash','{}',?,?)`, [NOW, NOW]);
  const capability = (id: string, config: unknown) => sqlite.run(
    "INSERT INTO device_capabilities(shop_id,device_id,capability,config_json,secret_json,created_at,updated_at) VALUES ('shop','cab',?,?,'{}',?,?)",
    [id, JSON.stringify(config), NOW, NOW]);
  capability("hinata_io", { transport: "embedded", coinKey: 32, channel: "m_cab" });
  capability("host", { nodeId: "ln", defaultProgram: null, programs });
  const setState = (capabilityId: string, key: string, value: unknown) => sqlite.run(
    `INSERT OR REPLACE INTO device_state(shop_id,device_id,capability,key,value_json,authority,changed_at)
     VALUES ('shop','cab',?,?,?,'observed',?)`, [capabilityId, key, JSON.stringify(value), NOW]);
  setState("hinata_io", "link", "online");

  const launcher = { online: true, program: "maimai" as string | null, reads: 0, calls: [] as Array<[string, Record<string, unknown>]>, configs: [] as any[] };
  const relay = {
    getByName: () => ({
      async nodeStatus() { launcher.reads++; return { online: launcher.online, program: launcher.program }; },
      async pushConfig(config: unknown) { launcher.configs.push(config); return { delivered: true }; },
      async callNode(method: string, params: Record<string, unknown>) {
        launcher.calls.push([method, params]);
        if (method === "host.switch") launcher.program = params.name as string;
        return { ok: true, result: {} };
      },
    }),
  };
  const limiter = { limit: async () => ({ success: true }) };
  const env = {
    DB: createD1DatabaseFromSqlite(sqlite), SESSION_SECRET: SECRET, URL_ENCRYPTION_KEY: "unit-test-key", MACHINE_RELAY: relay,
    RATE_LIMIT_5: limiter, RATE_LIMIT_10: limiter, RATE_LIMIT_20: limiter, RATE_LIMIT_30: limiter,
  } as unknown as Env;
  const app = createApp();
  const { ticket } = await mintResourceTicket(SECRET, "shop-code", "cab-pub");
  const headers = { "content-type": "application/json", "cf-connecting-ip": "203.0.113.9", authorization: `Bearer ${TOKEN}` };
  const request = async (method: string, path: string, body?: unknown) => {
    const response = await app.fetch(new Request(`https://prism.test${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), env);
    return { status: response.status, json: await response.json() as any };
  };
  const page = async (): Promise<Page> => (await request("GET", `/api/v1/devices/session/page?ticket=${encodeURIComponent(ticket)}`)).json.data;
  const act = async (action: string, payload?: Record<string, unknown>) => {
    const answer = await request("POST", "/api/v1/devices/session/action", { ticket, operationId: crypto.randomUUID(), action, payload });
    return { status: answer.status, ...(answer.json.data as { ok: boolean; page: Page; notices: Array<{ code: string }> }) };
  };
  const enter = async () => {
    const button = (await page()).blocks.at(-1) as PageButton;
    await act("entry", { ...button.payload, consent: true });
  };
  const grant = (code: string, expiresAt: string | null = null) => sqlite.run(
    "INSERT INTO asset_holdings(shop_id,id,player_id,asset_type,asset_code,quantity,active_at,expires_at) VALUES ('shop',?,'p1','pass',?,1,NULL,?)",
    [crypto.randomUUID(), code, expiresAt]);
  const memberGroup = () => request("PUT", "/api/v1/shops/shop-code/staff/identity-groups/member",
    { name: "会员", assets: [{ type: "pass", code: "month" }, { type: "pass", code: "year" }] });
  return { sqlite, env, launcher, request, page, act, enter, grant, memberGroup, setState };
}

const picker = (page: Page) => page.blocks.find((block): block is PageButton => block.kind === "button" && !!block.menu);
/** Everything on the page above the game switcher. */
const ids = (page: Page) => walkPageBlocks(page.blocks).map((block) => block.id).filter((id) => id !== "game");
const choices = (page: Page) => picker(page)?.menu!.options.map((option) => option.value) ?? [];

describe("games on the scanned page", () => {
  beforeEach(() => clearShopDependenciesCache());
  afterEach(() => clearShopDependenciesCache());

  it("leaves a launcher that shows players nothing as it was, without asking it", async () => {
    const { page, enter, launcher } = await fixture([{ name: "maimai", path: "C:\\maimai.bat" }]);
    await enter();
    const ready = await page();
    expect(ids(ready)).toEqual(["cards", "coin"]);
    expect(picker(ready)).toBeUndefined();
    expect(launcher.reads).toBe(0);
  });

  it("offers no switching before the player is in", async () => {
    const { page, act, launcher } = await fixture();
    expect(picker(await page())).toBeUndefined();
    const refused = await act("game.switch", { game: "chat", program: "maimai" });
    expect(refused).toMatchObject({ status: 200, ok: false, notices: [{ code: "CHECKIN_REQUIRED" }] });
    // The same for what was there before: a refusal thrown on the way is an answer, not a server error.
    expect(await act("coin")).toMatchObject({ status: 200, ok: false, notices: [{ code: "CHECKIN_REQUIRED" }] });
    expect(launcher.calls).toEqual([]);
  });

  it("ends the page with the running game and what this player may start", async () => {
    const { page, enter } = await fixture();
    await enter();
    const ready = await page();
    expect(ids(ready)).toEqual(["cards", "coin"]);
    // Where it stands is the server's choice: the last block, with no footer to be drawn specially.
    expect(ready.blocks.at(-1)).toBe(picker(ready)!);
    expect(ready.footer).toBeUndefined();
    expect(picker(ready)).toMatchObject({ style: "capsule", label: "舞萌 DX", action: "game.switch", payload: { program: "maimai" }, menu: { field: "game", selected: "maimai" } });
    expect(choices(ready)).toEqual(["maimai", "chat"]);
  });

  it("offers a group's game only while the player holds one of its assets, shown in the backpack or not", async () => {
    const { page, enter, grant, memberGroup } = await fixture();
    expect((await memberGroup()).status).toBe(200);
    await enter();
    grant("month", new Date(Date.now() - 1000).toISOString());
    expect(choices(await page())).toEqual(["maimai", "chat"]);
    grant("year");
    expect(choices(await page())).toEqual(["maimai", "chat", "vip"]);
  });

  it("lets a player use a running game they could not start, and warns that switching away is one way", async () => {
    const { page, act, enter, launcher, sqlite } = await fixture();
    launcher.program = "secret";
    await enter();
    const ready = await page();
    expect(ids(ready)).toEqual(["game-typing:secret", "game-text-title", "game-text:secret", "game-text-send:secret", "game-keys", "game-key-enter:secret", "game-key-escape:secret"]);
    expect(choices(ready)).toEqual(["secret", "maimai", "chat"]);
    expect(picker(ready)!.menu!.options[1]!.confirm!.body).toContain("切走后你无法再切回「活动游戏」");

    const sent = await act("game.text", { text: "玩家一号", program: "secret" });
    expect(sent.ok).toBe(true);
    expect(sent.notices[0]).toMatchObject({ code: "GAME_TEXT_SENT" });
    expect((await act("game.key", { gameKey: "enter", program: "secret" })).ok).toBe(true);
    expect(launcher.calls.map(([method, params]) => [method, params.text ?? params.key])).toEqual([["host.text", "玩家一号"], ["key.press", 13]]);
    // What was typed reached the machine and was not kept.
    const kept = JSON.stringify([sqlite.query("SELECT payload_json FROM device_events").all(), sqlite.query("SELECT * FROM device_operations").all(),
      sqlite.query("SELECT * FROM player_operations").all()]);
    expect(kept).not.toContain("玩家一号");

    const left = await act("game.switch", { game: "maimai", program: "secret" });
    expect(left.ok).toBe(true);
    expect(left.notices[0]).toMatchObject({ code: "GAME_SWITCHING" });
    // What staff and the shop's bot are told is the game's name, not the identifier the launcher goes by.
    expect(sqlite.query("SELECT json_extract(payload_json,'$.program') AS program FROM device_events WHERE kind='result' AND name='host.switch'").get())
      .toEqual({ program: "舞萌 DX" });
    expect(ids(left.page)).toEqual(["cards", "coin"]);
    expect(choices(left.page)).toEqual(["maimai", "chat"]);
    // Gone from the menu, and refused if asked for anyway.
    const back = await act("game.switch", { game: "secret", program: "maimai" });
    expect(back).toMatchObject({ ok: false, notices: [{ code: "GAME_NOT_AVAILABLE" }] });
    expect(launcher.program).toBe("maimai");
  });

  it("checks the right to start a game when asked, not when the page was read", async () => {
    const { page, act, enter, grant, memberGroup, sqlite, launcher } = await fixture();
    await memberGroup();
    await enter();
    grant("month");
    expect(choices(await page())).toContain("vip");
    sqlite.run("DELETE FROM asset_holdings");
    expect(await act("game.switch", { game: "vip", program: "maimai" })).toMatchObject({ ok: false, notices: [{ code: "GAME_NOT_AVAILABLE" }] });
    expect(launcher.calls).toEqual([]);
  });

  it("lets a player ask only for the game actions, never for the launcher's own commands", async () => {
    const { act, enter, launcher } = await fixture();
    await enter();
    for (const [action, payload] of [
      ["host.switch", { name: "secret" }], ["host.text", { text: "x" }], ["host.key", { key: 13 }], ["host.reboot", {}], ["host.powershell", { script: "x" }],
    ] as const) expect((await act(action, payload)).ok).toBe(false);
    // Nothing a player adds to a game action reaches the launcher.
    expect((await act("game.key", { gameKey: "enter", program: "maimai", key: 91 })).ok).toBe(false);
    expect((await act("game.switch", { game: "chat", program: "maimai", name: "secret" })).ok).toBe(true);
    expect(launcher.calls.map(([method, params]) => [method, params.name])).toEqual([["host.switch", "chat"]]);
  });

  it("sends nothing into a game other than the one the player saw, or that takes no typing", async () => {
    const { act, enter, launcher } = await fixture();
    await enter();
    expect(await act("game.text", { text: "昵称", program: "chat" })).toMatchObject({ ok: false, notices: [{ code: "GAME_CHANGED" }] });
    expect(await act("game.text", { text: "昵称", program: "maimai" })).toMatchObject({ ok: false, notices: [{ code: "GAME_CONTROL_UNAVAILABLE" }] });
    expect(await act("game.switch", { game: "chat", program: "secret" })).toMatchObject({ ok: false, notices: [{ code: "GAME_CHANGED" }] });
    expect(launcher.calls).toEqual([]);
  });

  it("gives each game the cabinet's card and coin or typing, never both", async () => {
    const { page, enter, launcher } = await fixture();
    await enter();
    launcher.program = "vip";
    expect(ids(await page())).toEqual(["cards", "coin"]);
    launcher.program = "chat";
    const typing = await page();
    expect(ids(typing)).not.toContain("cards");
    expect(ids(typing)).not.toContain("coin");
    expect(ids(typing)).toContain("game-text:chat");
    expect(picker(typing)!.menu!.options.map((option) => option.detail)).toEqual(["文字输入", "刷卡 · 投币"]);
  });

  it("keeps the card and coin, with no game controls, while the launcher cannot be asked", async () => {
    const { page, act, enter, launcher, setState } = await fixture();
    launcher.program = "chat";
    await enter();
    for (const stop of [() => { launcher.online = false; }, () => { launcher.online = true; setState("host", "maintenance", true); }]) {
      stop();
      const ready = await page();
      expect(ids(ready)).toEqual(["cards", "coin"]);
      expect(picker(ready)).toBeUndefined();
      expect(await act("game.switch", { game: "maimai", program: "chat" })).toMatchObject({ ok: false, notices: [{ code: "GAME_CONTROL_UNAVAILABLE" }] });
    }
    expect(launcher.calls).toEqual([]);
  });

  it("starts a game when none is running", async () => {
    const { page, enter, launcher } = await fixture();
    launcher.program = null;
    await enter();
    const ready = await page();
    expect(picker(ready)).toMatchObject({ label: "选择游戏", payload: { program: "" } });
    expect(picker(ready)!.menu!.selected).toBeUndefined();
  });

  it("keeps a group that games name, refuses unknown groups, and sends the machine only names and paths", async () => {
    const { request, memberGroup, launcher } = await fixture();
    await memberGroup();
    const base = "/api/v1/shops/shop-code/staff/identity-groups";
    expect((await request("PUT", `${base}/other`, { name: "会员", assets: [{ type: "pass", code: "month" }] })).status).toBe(409);
    expect((await request("PUT", `${base}/other`, { name: "别的", assets: [{ type: "pass", code: "nothing" }] })).status).toBe(422);
    expect((await request("PUT", `${base}/other`, { name: "别的", assets: [] })).status).toBe(422);
    const inUse = await request("DELETE", `${base}/member`);
    expect(inUse.status).toBe(409);
    expect(JSON.stringify(inUse.json)).toContain("游戏机 01");

    const unknown = await request("PUT", "/api/v1/merchant/machines/cab/host/config",
      { programs: [{ name: "a", path: "C:\\a.bat", access: { mode: "groups", groupIds: ["nobody"] } }] });
    expect(unknown.status).toBe(422);
    const saved = await request("PUT", "/api/v1/merchant/machines/cab/host/config", { programs: PROGRAMS });
    expect(saved.status).toBe(200);
    expect(launcher.configs.at(-1).programs).toEqual(PROGRAMS.map(({ name, path }) => ({ name, path })));

    await request("PUT", "/api/v1/merchant/machines/cab/host/config", { programs: [PROGRAMS[0]] });
    expect((await request("DELETE", `${base}/member`)).status).toBe(200);
    expect((await request("GET", base)).json.data.identityGroups).toEqual([]);
  });
});

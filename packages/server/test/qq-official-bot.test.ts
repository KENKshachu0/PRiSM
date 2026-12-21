import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { createPrivateKey, sign as cryptoSign } from "node:crypto";
import { createDefaultBotConfigV2, parseBotConfigV2 } from "@prism/core";
import { splitD1MigrationStatements } from "@prism/storage-sql";
import { createApp } from "../src/app.js";
import { createD1DatabaseFromSqlite } from "../src/local-server.js";
import { clearShopDependenciesCache } from "../src/middleware/tenant.js";
import { sha256 } from "../src/crypto.js";
import type { Env } from "../src/bindings.js";
import { groupsOf } from "./announce-groups.js";
import {
  PRISM_QQ_PANEL_REMARK,
  PRISM_QQ_PANEL_REMARKS,
  QqBotApiError,
  QqBotOpenApiClient,
  buildPrismQqPanelItems,
  buildQqQuickActionsKeyboard,
  buildQqStaffPlayerRows,
  clearQqSeenEvents,
  clearQqTokenCache,
  deliverQqOfficialAnnouncements,
  deliverQqOfficialIdleReminders,
  deliverQqOfficialMaintenance,
  deriveQqEd25519Seed,
  formatQqStaffEnrichedMarkdown,
  isQqWebhookTimestampFresh,
  packQqButtonsIntoRows,
  parseQqCommandText,
  parseQqDestination,
  qqButtonDedupKey,
  readQqBotC2cState,
  readQqBotGroupsState,
  renderQqBotMessage,
  resolveQqGroupPanelRouting,
  shortQqOpenIdLabel,
  signQqValidation,
  stripQqPlainTextUrls,
  syncQqBotCommandPanels,
  urlButton,
  verifyQqWebhookSignature,
} from "../src/resources/qq-bot/index.js";
import { applyQqSceneButtonConfig } from "../src/resources/qq-bot/render.js";
import { purgeExpiredPlatformState } from "../src/tasks/cron-handlers.js";

const NOW = new Date().toISOString();
const OWNER = "owner-token";

const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

function signTestWebhook(secret: string, timestamp: string, rawBody: string): string {
  const seed = deriveQqEd25519Seed(secret);
  const privateKey = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: "der",
    type: "pkcs8",
  });
  return cryptoSign(null, Buffer.from(`${timestamp}${rawBody}`, "utf8"), privateKey).toString("hex");
}

const freshTs = () => String(Math.floor(Date.now() / 1000));

function plan(sqlite: Database, id: string) {
  sqlite.run(
    `INSERT INTO pricing_configs(shop_id,id,kind,name,enabled,status,provider_json,created_at,updated_at)
     VALUES ('shop',?,'time.priority',?,1,'active',?,?,?)`,
    [id, id, JSON.stringify({
      id,
      timeZone: "UTC",
      rules: [{
        id: `${id}-rule`,
        label: "全天",
        priority: 0,
        timeRange: { start: "00:00", end: "00:00" },
        pricing: { unitMinutes: 60, unitPrice: 100, roundGraceMinutes: 0, priceCap: 100000 },
      }],
    }), NOW, NOW],
  );
}

async function fixture() {
  const sqlite = new Database(":memory:");
  sqlite.run("PRAGMA foreign_keys=OFF");
  const migrations = resolve(import.meta.dir, "../../../migrations");
  for (const name of readdirSync(migrations).filter((file) => file.endsWith(".sql")).sort()) {
    for (const sql of splitD1MigrationStatements(readFileSync(resolve(migrations, name), "utf8"))) {
      sqlite.run(sql);
    }
  }
  sqlite.run("INSERT INTO users(id,role,created_at,updated_at) VALUES ('owner-user','user',?,?)", [NOW, NOW]);
  sqlite.run(
    "INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES ('auth','owner-user',?,?)",
    [await sha256(OWNER), new Date(Date.now() + 86_400_000).toISOString()],
  );
  sqlite.run("INSERT INTO shops(id,public_id,name,latitude,longitude,radius_meters,created_by) VALUES ('shop','shop-code','Arcade',0,0,80,'owner-user')");
  sqlite.run("INSERT INTO shop_members(id,shop_id,user_id,role) VALUES ('m1','shop','owner-user','owner')");
  sqlite.run("INSERT INTO shop_billing_settings(shop_id,billing_enabled,auto_register,identity_binding_required) VALUES ('shop',1,1,0)");
  sqlite.run("INSERT INTO resource_groups(shop_id,id,name,enabled,default_pricing_config_id,created_at,updated_at) VALUES ('shop','default','默认资源组',1,'base',?,?)", [NOW, NOW]);
  sqlite.run("INSERT INTO asset_definitions(shop_id,type,code,name,stackable,status) VALUES ('shop','currency','paid','猫粮',1,'active')");
  plan(sqlite, "base");

  const env = {
    DB: createD1DatabaseFromSqlite(sqlite),
    SESSION_SECRET: "session-secret",
    URL_ENCRYPTION_KEY: "unit-test-key",
    APP_ORIGIN: "https://prism.test",
  } as unknown as Env;
  const app = createApp();

  const call = async (method: string, path: string, token: string, body?: unknown) => {
    const response = await app.fetch(
      new Request(`https://prism.test${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      env,
    );
    const json = (await response.json()) as any;
    return { status: response.status, body: json?.data ?? json };
  };

  return { sqlite, env, app, call };
}

describe("QQ Official Bot Webhook adapter", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    clearShopDependenciesCache();
    clearQqTokenCache();
    clearQqSeenEvents();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    clearShopDependenciesCache();
    clearQqTokenCache();
    clearQqSeenEvents();
  });

  it("matches Tencent official Ed25519 callback validation test vector (op=13)", () => {
    // Official test vector from https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/event-emit/webhook.html
    const result = signQqValidation("DG5g3B4j9X2KOErG", "1725442341", "Arq0D5A61EgUu4OxUvOp");
    expect(result).toEqual({
      plain_token: "Arq0D5A61EgUu4OxUvOp",
      signature: "87befc99c42c651b3aac0278e71ada338433ae26fcb24307bdc5ad38c1adc2d01bcfcadc0842edac85e85205028a1132afe09280305f13aa6909ffc2d652c706",
    });
  });

  it("verifies Ed25519 request signatures and derives Tencent official public key", () => {
    // Official key-derivation vector from https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/interface-framework/sign.html
    const secret = "naOC0ocQE3shWLAfffVLB1rhYPG7";
    const seed = deriveQqEd25519Seed(secret);
    expect(new TextDecoder().decode(seed)).toBe("naOC0ocQE3shWLAfffVLB1rhYPG7naOC");

    const body = '{"op":0,"d":{},"t":"GATEWAY_EVENT_NAME"}';
    const ts = "1725442341";
    const sig = signTestWebhook(secret, ts, body);

    expect(verifyQqWebhookSignature(secret, ts, body, sig)).toBe(true);
    expect(verifyQqWebhookSignature(secret, "1725442342", body, sig)).toBe(false);
    expect(verifyQqWebhookSignature(secret, ts, `${body} `, sig)).toBe(false);
    expect(verifyQqWebhookSignature("wrong-secret", ts, body, sig)).toBe(false);
    expect(verifyQqWebhookSignature(secret, ts, body, "not-hex")).toBe(false);
  });

  it("parses QQ commands, mentions, and destinations", () => {
    expect(parseQqCommandText(" /login ")).toEqual({ name: "login", args: [] });
    expect(parseQqCommandText("<@!9999> /入场")).toEqual({ name: "login", args: [] });
    expect(parseQqCommandText("/ADD 10 20", [
      { id: "bot-id", is_you: true },
      { id: "user-2", member_openid: "OPENID_TARGET", username: "小红全局", member_nickname: "小红" },
    ])).toEqual({
      name: "add",
      args: ["10", "20"],
      target: { provider: "qqbot", subject: "OPENID_TARGET", name: "小红全局", nickname: "小红全局", groupCard: "小红" },
    });
    expect(parseQqCommandText("普通聊天内容")).toBeNull();

    expect(parseQqDestination("qqbot:GROUP_ABC")).toEqual({ kind: "group", openId: "GROUP_ABC" });
    expect(parseQqDestination("qqbot:group:GROUP_ABC")).toEqual({ kind: "group", openId: "GROUP_ABC" });
    expect(parseQqDestination("qqbot:private:USER_XYZ")).toEqual({ kind: "private", openId: "USER_XYZ" });
    expect(parseQqDestination("onebot:12345")).toBeNull();
  });

  it("caches access_token and detects HTTP 200 business errors", async () => {
    let tokenCalls = 0;
    let now = 1_000_000;
    const client = new QqBotOpenApiClient({
      appId: "11111111",
      clientSecret: "secret-abc",
      now: () => now,
      fetch: (async () => {
        tokenCalls++;
        return new Response(JSON.stringify({ access_token: `tok-${tokenCalls}`, expires_in: "120" }), { status: 200 });
      }) as unknown as typeof fetch,
    });

    expect(await client.getAccessToken()).toBe("tok-1");
    expect(await client.getAccessToken()).toBe("tok-1");
    expect(tokenCalls).toBe(1);

    // Advance into the 60s refresh window.
    now += 61_000;
    expect(await client.getAccessToken()).toBe("tok-2");
    expect(tokenCalls).toBe(2);

    // Business error returned with HTTP 200.
    const failing = new QqBotOpenApiClient({
      appId: "bad-app",
      clientSecret: "bad-secret",
      fetch: (async () =>
        new Response(JSON.stringify({ code: 100007, message: "appid invalid" }), { status: 200 })) as unknown as typeof fetch,
    });
    await expect(failing.getAccessToken()).rejects.toBeInstanceOf(QqBotApiError);
  });

  it("handles op=13 validation, op=0 group/C2C commands, deduplication, and proactive announcements without DO", async () => {
    const { sqlite, app, env, call } = await fixture();
    const appId = "11111111";
    const clientSecret = "DG5g3B4j9X2KOErG";

    const created = await call("POST", "/api/v1/merchant/bots", OWNER, {
      shopId: "shop",
      name: "QQ 官方机器人",
      adapter: "qq_official",
      config: parseBotConfigV2({
        adapter: "qq_official",
        qqOfficial: { appId, sandbox: false },
        announceGroups: groupsOf([
          {
            events: ["session.started"],
            sources: ["page"],
            to: ["qqbot:GROUP_ANNOUNCE", "qqbot:private:STAFF_OPENID"],
          },
        ]),
      }),
      qqOfficialSecret: clientSecret,
    });
    expect(created.status).toBe(201);
    const machine = created.body.bot;
    expect(machine.hasQqOfficialSecret).toBe(true);
    // Stateless QQ Official Bots must NOT mint an unused Koishi integration token.
    expect(machine.hasBotToken).toBe(false);
    expect(machine.qqOfficialWebhookUrl).toBe(`https://prism.test/integration/qq-bot/${machine.publicId}`);

    const webhookPath = `/integration/qq-bot/${machine.publicId}`;

    // 1. op=13 callback URL validation returns exact raw JSON without { data } wrapper.
    const validationRes = await app.fetch(
      new Request(`https://prism.test${webhookPath}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-bot-appid": appId,
        },
        body: JSON.stringify({
          op: 13,
          d: { plain_token: "Arq0D5A61EgUu4OxUvOp", event_ts: "1725442341" },
        }),
      }),
      env,
    );
    expect(validationRes.status).toBe(200);
    expect((await validationRes.json()) as unknown).toEqual({
      plain_token: "Arq0D5A61EgUu4OxUvOp",
      signature: "87befc99c42c651b3aac0278e71ada338433ae26fcb24307bdc5ad38c1adc2d01bcfcadc0842edac85e85205028a1132afe09280305f13aa6909ffc2d652c706",
    });

    // Reject malformed op=13 challenges (Ed25519 oracle hardening) & non-object JSON arrays.
    const oracleRes = await app.fetch(
      new Request(`https://prism.test${webhookPath}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-bot-appid": appId },
        body: JSON.stringify({
          op: 13,
          d: { plain_token: "forged\nmultiline", event_ts: "not-a-timestamp" },
        }),
      }),
      env,
    );
    expect(oracleRes.status).toBe(400);

    const jsonArrayRes = await app.fetch(
      new Request(`https://prism.test${webhookPath}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-bot-appid": appId },
        body: JSON.stringify([1, 2, 3]),
      }),
      env,
    );
    expect(jsonArrayRes.status).toBe(400);

    // 2. Reject invalid signature and mismatched AppID on op=0.
    const badSigRes = await app.fetch(
      new Request(`https://prism.test${webhookPath}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-bot-appid": appId,
          "x-signature-timestamp": freshTs(),
          "x-signature-ed25519": "00".repeat(64),
        },
        body: JSON.stringify({ op: 0, t: "GROUP_AT_MESSAGE_CREATE", d: {} }),
      }),
      env,
    );
    expect(badSigRes.status).toBe(401);

    const badAppRes = await app.fetch(
      new Request(`https://prism.test${webhookPath}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-bot-appid": "99999999" },
        body: JSON.stringify({ op: 0 }),
      }),
      env,
    );
    expect(badAppRes.status).toBe(403);

    // 3. Intercept OpenAPI calls for op=0 group & C2C commands.
    const sent: Array<{ url: string; auth: string | null; body: any }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://api.bot.qq.com/app/getAppAccessToken") {
        return new Response(JSON.stringify({ access_token: "qq-test-token", expires_in: "7200" }), { status: 200 });
      }
      if (url.includes("/v2/groups/") && url.endsWith("/info")) {
        return new Response(JSON.stringify({ code: 11253, message: "应用无接口访问权限" }), { status: 403 });
      }
      const headers = new Headers(init?.headers);
      sent.push({
        url,
        auth: headers.get("authorization"),
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return new Response(JSON.stringify({ id: "ROBOT1.0_reply", timestamp: NOW }), { status: 200 });
    }) as unknown as typeof fetch;

    const sendSigned = async (payload: Record<string, unknown>) => {
      const raw = JSON.stringify(payload);
      const ts = freshTs();
      const sig = signTestWebhook(clientSecret, ts, raw);
      return app.fetch(
        new Request(`https://prism.test${webhookPath}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-bot-appid": appId,
            "x-signature-timestamp": ts,
            "x-signature-ed25519": sig,
          },
          body: raw,
        }),
        env,
      );
    };

    // 3a. Unbound QQBot user running commands does NOT auto-create a profile; instead guides to web binding.
    const unboundGroupRes = await sendSigned({
      op: 0,
      id: "evt-unbound-group",
      t: "GROUP_AT_MESSAGE_CREATE",
      d: {
        id: "MSG_UNBOUND_GROUP_1",
        group_openid: "GROUP_OPENID_1",
        content: " /login",
        author: { id: "USER_OPENID_1", member_openid: "USER_OPENID_1", username: "小明" },
      },
    });
    expect(unboundGroupRes.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body.markdown.content).toContain("账号尚未绑定");
    expect(sent[0]!.body.markdown.content).toContain("前往网页获取绑定码");
    expect(sent[0]!.body.markdown.content).toContain(encodeURIComponent("/bind "));
    expect(sent[0]!.body.keyboard.content.rows[0].buttons.some((b: any) => b.id === "err_bind_web" && b.action.data === "https://prism.test/t/shop-code")).toBe(true);
    expect(sqlite.query("SELECT COUNT(*) AS n FROM players WHERE shop_id='shop'").get()).toEqual({ n: 0 });
    expect(sqlite.query("SELECT COUNT(*) AS n FROM player_identities WHERE shop_id='shop'").get()).toEqual({ n: 0 });

    const beforeUnboundC2c = sent.length;
    const unboundC2cRes = await sendSigned({
      op: 0,
      id: "evt-unbound-c2c",
      t: "C2C_MESSAGE_CREATE",
      d: {
        id: "MSG_UNBOUND_C2C_1",
        content: "/wallet",
        author: { id: "USER_OPENID_1", user_openid: "USER_OPENID_1", username: "小明" },
      },
    });
    expect(unboundC2cRes.status).toBe(200);
    const unboundC2cMsg = sent.slice(beforeUnboundC2c).find((m) => m.body?.msg_type === 2);
    expect(unboundC2cMsg?.body.markdown.content).toContain("账号尚未绑定");
    expect(unboundC2cMsg?.body.markdown.content).toContain("请在店铺 QQ 群内");
    expect(sqlite.query("SELECT COUNT(*) AS n FROM players WHERE shop_id='shop'").get()).toEqual({ n: 0 });

    // Issuing a binding code on web and running /bind in group creates the profile during bind (not before).
    sqlite.run("INSERT INTO users(id,role,created_at,updated_at) VALUES ('u_web_1','user',?,?)", [NOW, NOW]);
    const webToken = "web-tok-user-1";
    sqlite.run(
      "INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES ('auth_web_1','u_web_1',?,?)",
      [await sha256(webToken), new Date(Date.now() + 86_400_000).toISOString()],
    );
    const codeRes = await call("POST", "/api/v1/shops/shop-code/platform-binding", webToken);
    expect(codeRes.status).toBe(200);
    const beforeWebBind = sent.length;
    const bindWebRes = await sendSigned({
      op: 0,
      id: "evt-bind-web-1",
      t: "GROUP_AT_MESSAGE_CREATE",
      d: {
        id: "MSG_BIND_WEB_1",
        group_openid: "GROUP_OPENID_1",
        content: `/bind ${codeRes.body.code}`,
        author: { id: "USER_OPENID_1", member_openid: "USER_OPENID_1", username: "小明" },
      },
    });
    expect(bindWebRes.status).toBe(200);
    const bindWebMsg = sent.slice(beforeWebBind).find((m) => m.body?.msg_type === 2);
    expect(bindWebMsg?.body.markdown.content).toContain("账号绑定成功");
    expect(sqlite.query("SELECT COUNT(*) AS n FROM players WHERE shop_id='shop'").get()).toEqual({ n: 1 });
    expect(
      sqlite.query("SELECT provider, subject FROM player_identities WHERE shop_id='shop' ORDER BY provider").all(),
    ).toEqual([
      { provider: "qqbot", subject: "USER_OPENID_1" },
      { provider: "web-account", subject: "u_web_1" },
    ]);

    // Attaching another QQ OpenID to the same web account reuses the existing profile instead of creating a new one.
    const codeRes2 = await call("POST", "/api/v1/shops/shop-code/platform-binding", webToken);
    expect(codeRes2.status).toBe(200);
    const bindWebRes2 = await sendSigned({
      op: 0,
      id: "evt-bind-web-2",
      t: "GROUP_AT_MESSAGE_CREATE",
      d: {
        id: "MSG_BIND_WEB_2",
        group_openid: "GROUP_OPENID_1",
        content: `/bind ${codeRes2.body.code}`,
        author: { id: "USER_OPENID_1_ALT", member_openid: "USER_OPENID_1_ALT", username: "小明小号" },
      },
    });
    expect(bindWebRes2.status).toBe(200);
    expect(sqlite.query("SELECT COUNT(*) AS n FROM players WHERE shop_id='shop'").get()).toEqual({ n: 1 });

    // Group /login command (rich Markdown + contextual keyboard buttons) for bound player
    const beforeLogin = sent.length;
    const loginPayload = {
      op: 0,
      id: "evt-1",
      t: "GROUP_AT_MESSAGE_CREATE",
      d: {
        id: "MSG_GROUP_1",
        group_openid: "GROUP_OPENID_1",
        content: " /login",
        author: { id: "USER_OPENID_1", member_openid: "USER_OPENID_1", username: "小明" },
      },
    };
    const loginRes = await sendSigned(loginPayload);
    expect(loginRes.status).toBe(200);
    expect((await loginRes.json()) as unknown).toEqual({ op: 12 });
    const loginMsgs = sent.slice(beforeLogin);
    expect(loginMsgs.length).toBe(1);
    expect(loginMsgs[0]!.url).toBe("https://api.bot.qq.com/v2/groups/GROUP_OPENID_1/messages");
    expect(loginMsgs[0]!.auth).toBe("QQBot qq-test-token");
    expect(loginMsgs[0]!.body).toMatchObject({
      msg_type: 2,
      msg_id: "MSG_GROUP_1",
      msg_seq: 1,
    });
    expect(loginMsgs[0]!.body.content).toBeUndefined();
    expect(loginMsgs[0]!.body.markdown.content).toContain("### 🟢 已入场");
    expect(loginMsgs[0]!.body.markdown.content).not.toContain("\n> ");
    expect(loginMsgs[0]!.body.markdown.content).not.toContain("***");
    expect(loginMsgs[0]!.body.markdown.content).not.toContain("· Arcade");
    expect(loginMsgs[0]!.body.keyboard.content.rows.length).toBeGreaterThan(0);

    // Duplicate delivery of same msg_id is ignored
    const dupRes = await sendSigned(loginPayload);
    expect(dupRes.status).toBe(200);
    expect(sent.length).toBe(beforeLogin + 1);

    // C2C /wallet command triggers typing indicator (msg_type=6) + rich Markdown reply (msg_type=2)
    const beforeWallet = sent.length;
    const walletRes = await sendSigned({
      op: 0,
      id: "evt-2",
      t: "C2C_MESSAGE_CREATE",
      d: {
        id: "MSG_C2C_1",
        content: "/wallet",
        author: { id: "USER_OPENID_1", user_openid: "USER_OPENID_1", username: "小明" },
      },
    });
    expect(walletRes.status).toBe(200);
    const c2cMsgs = sent.slice(beforeWallet);
    const typingMsg = c2cMsgs.find((m) => m.body.msg_type === 6);
    const walletMsg = c2cMsgs.find((m) => m.body.msg_type === 2);
    expect(typingMsg?.url).toBe("https://api.bot.qq.com/v2/users/USER_OPENID_1/messages");
    expect(typingMsg?.body.input_notify).toEqual({ input_type: 1, input_second: 15 });
    expect(walletMsg?.url).toBe("https://api.bot.qq.com/v2/users/USER_OPENID_1/messages");
    expect(walletMsg?.body.msg_id).toBe("MSG_C2C_1");
    expect(walletMsg?.body.markdown.content).toContain("钱包余额");

    // 3b. INTERACTION_CREATE callback button click -> PUT /interactions/{id} + passive event_id reply
    const beforeInteractionCount = sent.length;
    const interactionRes = await sendSigned({
      op: 0,
      id: "INTERACTION_CREATE:evt-inter-1",
      t: "INTERACTION_CREATE",
      d: {
        id: "inter-uuid-1",
        type: 11,
        scene: "group",
        group_openid: "GROUP_OPENID_1",
        group_member_openid: "USER_OPENID_1",
        data: {
          resolved: {
            button_id: "billing",
            button_data: "cmd:/billing",
          },
        },
      },
    });
    expect(interactionRes.status).toBe(200);
    const afterInteraction = sent.slice(beforeInteractionCount);
    expect(afterInteraction.some((m) => m.url === "https://api.bot.qq.com/interactions/inter-uuid-1" && m.body.code === 0)).toBe(true);
    const billingReply = afterInteraction.find((m) => m.url === "https://api.bot.qq.com/v2/groups/GROUP_OPENID_1/messages");
    expect(billingReply?.body.event_id).toBe("INTERACTION_CREATE:evt-inter-1");
    expect(billingReply?.body.msg_type).toBe(2);

    // 3c. GROUP_ADD_ROBOT + GROUP_MSG_REJECT + FRIEND_ADD lifecycle events
    const beforeLifecycleCount = sent.length;
    await sendSigned({
      op: 0,
      id: "GROUP_ADD_ROBOT:evt-join-1",
      t: "GROUP_ADD_ROBOT",
      d: { group_openid: "GROUP_NEW_1", op_member_openid: "USER_OPENID_1" },
    });
    await sendSigned({
      op: 0,
      id: "FRIEND_ADD:evt-friend-1",
      t: "FRIEND_ADD",
      d: { openid: "USER_FRIEND_1" },
    });
    await sendSigned({
      op: 0,
      id: "GROUP_MSG_REJECT:evt-rej-1",
      t: "GROUP_MSG_REJECT",
      d: { group_openid: "GROUP_ANNOUNCE" },
    });
    const lifecycleMsgs = sent.slice(beforeLifecycleCount);
    expect(lifecycleMsgs.some((m) => m.url.includes("/v2/groups/GROUP_NEW_1/messages") && m.body.event_id === "GROUP_ADD_ROBOT:evt-join-1")).toBe(true);
    expect(lifecycleMsgs.some((m) => m.url.includes("/v2/users/USER_FRIEND_1/messages") && m.body.event_id === "FRIEND_ADD:evt-friend-1")).toBe(true);

    // 4. Proactive announcement delivery without ShopHub DO (skips GROUP_ANNOUNCE marked rejectProactive)
    const beforeAnnounceCount = sent.length;
    await deliverQqOfficialAnnouncements(env, "shop", {
      key: "session.started",
      resourceId: "res-1",
      resourceName: "门口二维码",
      player: {
        playerId: "p-1",
        displayName: "小明",
        identities: [{ provider: "qqbot", subject: "USER_OPENID_1", name: "QQ小明" }],
      },
      via: "page",
      values: { plan: "基础方案" },
    });

    const announceMsgs = sent.slice(beforeAnnounceCount);
    expect(announceMsgs.length).toBe(1);
    expect(announceMsgs[0]!.url).toBe("https://api.bot.qq.com/v2/users/STAFF_OPENID/messages");
    expect(announceMsgs[0]!.body.msg_id).toBeUndefined();
    expect(announceMsgs[0]!.body.markdown.content).toContain("### 🚪 玩家入场");
    expect(announceMsgs[0]!.body.markdown.content).not.toContain("· Arcade");
    // Unbound/non-staff DM does not expose internal playerId (`p-1`).
    expect(announceMsgs[0]!.body.markdown.content).toContain("**QQ小明**");
    expect(announceMsgs[0]!.body.markdown.content).not.toContain("p-1");

    // 5. Non-staff C2C side-effect commands (e.g. /bind) are refused with web guidance, and non-command C2C gets rich auto-reply.
    const beforeC2cGuard = sent.length;
    const c2cBindRes = await sendSigned({
      op: 0,
      id: "evt-c2c-bind",
      t: "C2C_MESSAGE_CREATE",
      d: {
        id: "MSG_C2C_BIND",
        content: "/bind 123456",
        author: { id: "USER_OPENID_1", user_openid: "USER_OPENID_1" },
      },
    });
    expect(c2cBindRes.status).toBe(200);
    const c2cBindReplies = sent.slice(beforeC2cGuard).filter((m) => m.body?.msg_type !== 6);
    expect(c2cBindReplies.length).toBe(1);
    expect(c2cBindReplies[0]!.body.markdown.content).toContain("仅支持在店铺 QQ 群内使用");
    expect(c2cBindReplies[0]!.body.keyboard.content.rows[0].buttons.some((b: any) => b.action.type === 0 && b.action.data === "https://prism.test/t/shop-code")).toBe(true);

    const beforeC2cChat = sent.length;
    const c2cChatRes = await sendSigned({
      op: 0,
      id: "evt-c2c-chat",
      t: "C2C_MESSAGE_CREATE",
      d: {
        id: "MSG_C2C_CHAT",
        content: "老板在吗，机台卡币了",
        author: { id: "USER_OPENID_1", user_openid: "USER_OPENID_1" },
      },
    });
    expect(c2cChatRes.status).toBe(200);
    const c2cChatReplies = sent.slice(beforeC2cChat);
    expect(c2cChatReplies.length).toBe(1);
    expect(c2cChatReplies[0]!.body.msg_type).toBe(2);
    expect(c2cChatReplies[0]!.body.markdown.content).toContain("自动服务助手");
    expect(c2cChatReplies[0]!.body.keyboard.content.rows.flatMap((r: any) => r.buttons).some((b: any) => b.action.type === 0 && b.action.data === "https://prism.test/t/shop-code")).toBe(true);
  });

  it("gracefully degrades keyboard -> markdown -> plain text and supports rich media & wakeup", async () => {
    const calls: Array<{ url: string; body: any }> = [];
    const client = new QqBotOpenApiClient({
      appId: "22222222",
      clientSecret: "secret-fallback",
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        if (url === "https://api.bot.qq.com/app/getAppAccessToken") {
          return new Response(JSON.stringify({ access_token: "fb-tok", expires_in: 7200 }), { status: 200 });
        }
        calls.push({ url, body });
        if (url.endsWith("/files")) {
          return new Response(JSON.stringify({ file_info: "MEDIA_INFO_123", ttl: 3600 }), { status: 200 });
        }
        // Reject keyboard payload, reject markdown payload, accept plain text.
        if (body?.keyboard) {
          return new Response(JSON.stringify({ code: 40034127, message: "no keyboard permission" }), { status: 400 });
        }
        if (body?.msg_type === 2) {
          return new Response(JSON.stringify({ code: 40034011, message: "markdown rejected" }), { status: 400 });
        }
        return new Response(JSON.stringify({ id: "msg-ok" }), { status: 200 });
      }) as unknown as typeof fetch,
    });

    let seq = 1;
    const res = await client.sendRichGroupMessage("GRP_FB", {
      text: "纯文本回退内容",
      markdown: "### 卡片内容",
      keyboard: { content: { rows: [] } },
      msgId: "MSG_FB_1",
      nextSeq: () => seq++,
    });
    expect(res.id).toBe("msg-ok");
    expect(calls.length).toBe(3);
    expect(calls[0]!.body.keyboard).toBeDefined();
    expect(calls[1]!.body.msg_type).toBe(2);
    expect(calls[1]!.body.keyboard).toBeUndefined();
    expect(calls[2]!.body.msg_type).toBe(0);
    expect(calls[2]!.body.content).toBe("纯文本回退内容");
    expect(calls[2]!.body.msg_seq).toBe(3);

    const uploaded = await client.uploadGroupFile("GRP_FB", { fileType: 1, url: "https://example.com/qr.png" });
    expect(uploaded.file_info).toBe("MEDIA_INFO_123");
    await client.sendPrivateMessage("USR_1", { content: "余额提醒", isWakeup: true });
    expect(calls.at(-1)!.body).toMatchObject({ msg_type: 0, content: "余额提醒", is_wakeup: true });
  });

  it("syncs fine-grained QQ /v2/panels for groups (player/admin) and c2c (unbound/player/staff) without only_admin", async () => {
    // Player panel in readonly mode hides effect commands and never emits only_admin.
    const readonlyItems = buildPrismQqPanelItems({
      audience: "player",
      playerCommands: "readonly",
      powerOffStaffOnly: true,
      commandAliases: {
        login: { label: "上机", aliases: ["开玩"] },
        wallet: { label: "猫粮" },
      },
    });
    expect(readonlyItems.length).toBeLessThanOrEqual(20);
    expect(readonlyItems.every((i) => i.only_admin === undefined)).toBe(true);
    expect(readonlyItems.some((i) => i.name === "/上机")).toBe(false);
    expect(readonlyItems.some((i) => i.name === "/logout")).toBe(false);
    expect(readonlyItems.some((i) => i.name === "/猫粮")).toBe(true);
    expect(readonlyItems.some((i) => i.name === "/show")).toBe(true);

    // Unbound C2C panel shows public read-only queries (no /bind) filtered by commandAccess;
    // c2c_player shows strictly read-only queries; admin includes staff commands + /events <= 20 items (without removed /group.name).
    const unboundItems = buildPrismQqPanelItems({
      audience: "unbound",
      linkItem: { name: "打开店铺网页", desc: "网页自助入场", url: "https://prism.test/t/shop1" },
    });
    expect(unboundItems.map((i) => i.name)).toEqual(["/list", "/show", "/table.list", "打开店铺网页"]);
    expect(unboundItems.at(-1)).toMatchObject({ type: "link", link: "https://prism.test/t/shop1" });

    const unboundFilteredItems = buildPrismQqPanelItems({
      audience: "unbound",
      commandAccess: { list: "staff", show: "all", "table.list": "disabled" } as any,
    });
    expect(unboundFilteredItems.map((i) => i.name)).toEqual(["/show"]);

    const c2cPlayerItems = buildPrismQqPanelItems({ audience: "c2c_player" });
    expect(c2cPlayerItems.map((i) => i.name)).toEqual([
      "/billing",
      "/wallet",
      "/items",
      "/history",
      "/list",
      "/show",
      "/table.list",
      "/shop.stock",
    ]);

    const adminItems = buildPrismQqPanelItems({
      audience: "admin",
      includeBind: false,
      linkItem: { name: "打开商家后台", desc: "管理玩家与账单", url: "https://prism.test/merchant/shop1/players" },
    });
    expect(adminItems.length).toBeLessThanOrEqual(20);
    expect(adminItems.every((i) => i.only_admin === undefined)).toBe(true);
    expect(adminItems.some((i) => i.name === "/add")).toBe(true);
    expect(adminItems.some((i) => i.name === "/addx")).toBe(true);
    expect(adminItems.some((i) => i.name === "/del")).toBe(true);
    expect(adminItems.some((i) => i.name === "/overwrite")).toBe(true);
    expect(adminItems.some((i) => i.name === "/events")).toBe(true);
    expect(adminItems.some((i) => i.name === "/shop.restock")).toBe(true);
    expect(adminItems.some((i) => i.name === "/shop.stock")).toBe(true);
    expect(adminItems.some((i) => i.name === "/group.name")).toBe(false);
    expect(adminItems.some((i) => i.name === "/bind")).toBe(false);
    expect(adminItems.at(-1)).toMatchObject({ type: "link", name: "打开商家后台" });

    // QQ identity rendering resolves flat scoped names (`default`, `group:<id>`, etc.)
    // and always keeps PRiSM ID appended at the end.
    const groupIdentityMsg = [
      {
        player: {
          playerId: "p_1",
          displayName: "alice",
          identities: [
            {
              provider: "qqbot",
              subject: "OPENID_1234",
              name: "QQ昵称B",
              names: {
                default: "QQ昵称B",
                "group:GRP_A": "群A名片",
                "group:GRP_B": "群B名片",
              },
            },
          ],
        },
      },
      { text: " 已退场" },
    ];
    expect(renderQqBotMessage(groupIdentityMsg, { nameDisplayMode: "group_card", groupOpenId: "GRP_A" })).toBe("群A名片 已退场");
    expect(renderQqBotMessage(groupIdentityMsg, { nameDisplayMode: "group_card", groupOpenId: "GRP_A", includePlayerId: true })).toBe("群A名片 (p_1) 已退场");
    expect(renderQqBotMessage(groupIdentityMsg, { nameDisplayMode: "group_card", groupOpenId: "GRP_B", includePlayerId: true })).toBe("群B名片 (p_1) 已退场");
    expect(renderQqBotMessage(groupIdentityMsg, { nameDisplayMode: "group_card", groupOpenId: "GRP_OTHER", includePlayerId: true })).toBe("QQ昵称B (p_1) 已退场");
    expect(renderQqBotMessage(groupIdentityMsg, { nameDisplayMode: "nickname", groupOpenId: "GRP_A", includePlayerId: true })).toBe("QQ昵称B (p_1) 已退场");
    expect(renderQqBotMessage(groupIdentityMsg, { nameDisplayMode: "group_card", groupOpenId: "GRP_A", markdown: true })).toBe("**群A名片** 已退场");
    expect(renderQqBotMessage(groupIdentityMsg, { nameDisplayMode: "group_card", groupOpenId: "GRP_A", markdown: true, includePlayerId: true })).toBe('**群A名片** (<qqbot-cmd-input text="p_1" show="p_1" />) 已退场');
    expect(shortQqOpenIdLabel("A1B2C3D4E5F6")).toBe("未绑定QQ用户 (…E5F6)");

    // Staff Markdown enrichment ALWAYS passes canonical `playerId` in command payloads (even when displayName has spaces).
    const c2cStaffMd = formatQqStaffEnrichedMarkdown({
      baseMarkdown: "",
      commandName: "list",
      shopName: "测试店",
      shopCode: "shop1",
      appOrigin: "https://prism.test",
      staffPlayers: [{ playerId: "p_1", displayName: "alice 空格名", detail: "1h20m" }],
    });
    // `<qqbot-cmd-enter>` can't carry a label, so QQ would print the raw command in place of the name.
    expect(c2cStaffMd).not.toContain("qqbot-cmd-enter");
    expect(c2cStaffMd).toContain(`<qqbot-cmd-input text="${encodeURIComponent("/billing p_1")}" show="${encodeURIComponent("alice 空格名")}" />`);
    expect(c2cStaffMd).toContain('(<qqbot-cmd-input text="p_1" show="p_1" />)');
    expect(c2cStaffMd).toContain("[后台](https://prism.test/merchant/shop1/players?player=p_1)");

    const groupStaffMd = formatQqStaffEnrichedMarkdown({
      baseMarkdown: "",
      commandName: "events",
      shopName: "测试店",
      shopCode: "shop1",
      appOrigin: "https://prism.test",
      staffPlayers: [{ playerId: "p_1", displayName: "alice 空格名", detail: "14:22 退场", eventKind: "leave" }],
    });
    expect(groupStaffMd).toContain(`<qqbot-cmd-input text="${encodeURIComponent("/billing p_1")}" show="${encodeURIComponent("alice 空格名")}" />`);
    expect(groupStaffMd).toContain("🧾");
    expect(groupStaffMd).toContain("[后台](https://prism.test/merchant/shop1/players?player=p_1)");

    // Player card: the text line holds only operations that need an argument, everything one-tap is a button.
    const uuid = "f14783b1-73a6-42da-bd23-30c86bf42498";
    const uuidPlayer = { player: { playerId: uuid, displayName: "蓝鲸鱼", identities: [] } };
    const cardBody = renderQqBotMessage([{ text: "玩家：" }, uuidPlayer], { markdown: true, includePlayerId: true });
    expect(cardBody).toBe(`玩家：**蓝鲸鱼** (<qqbot-cmd-input text="${uuid}" show="f14783b1" />)`);
    const staffCard = (body: string, inShop?: boolean) =>
      formatQqStaffEnrichedMarkdown({
        baseMarkdown: body,
        commandName: "billing",
        shopName: "测试店",
        shopCode: "shop1",
        appOrigin: "https://prism.test",
        staffPlayer: { playerId: uuid, displayName: "蓝鲸鱼", ...(inShop === undefined ? {} : { inShop }) },
      });
    const visible = (md: string) =>
      md.replace(/<qqbot-cmd-input text="[^"]*" show="([^"]*)" \/>/g, (_, show: string) => decodeURIComponent(show));
    expect(visible(staffCard(cardBody, true))).toBe(
      "玩家：**蓝鲸鱼** (f14783b1)\n\n🛠️ **店员操作**：加赠送 · 加付费 · 扣余额 · 调价结账 · 代上桌",
    );
    expect(visible(staffCard(cardBody, false))).toContain("🛠️ **店员操作**：加赠送 · 加付费 · 扣余额");
    expect(visible(staffCard(cardBody, false))).not.toContain("调价结账");
    expect(visible(staffCard("操作成功", true))).toContain("**店员操作**（**蓝鲸鱼** f14783b1）：");

    const staffLabels = (inShop: boolean | undefined, extra: { mode?: "broadcast"; announcementKey?: string } = {}) => {
      const prefixRows = buildQqStaffPlayerRows(
        { playerId: uuid, displayName: "蓝鲸鱼", ...(inShop === undefined ? {} : { inShop }) },
        { shopCode: "shop1", appOrigin: "https://prism.test", ...extra },
      );
      const keyboard = buildQqQuickActionsKeyboard({ isPrivate: true, isStaff: true, prefixRows });
      return keyboard && "content" in keyboard
        ? keyboard.content.rows.map((row) => row.buttons.map((btn) => btn.render_data.label))
        : [];
    };
    expect(staffLabels(true)).toEqual([
      ["刷新账单", "查钱包", "游玩记录", "拥有物品"],
      ["代为退场", "免单结账"],
      ["代下桌", "打开后台"],
    ]);
    expect(staffLabels(false)).toEqual([
      ["玩家概览", "查钱包", "游玩记录", "拥有物品"],
      ["代为入场", "打开后台"],
    ]);
    expect(staffLabels(undefined)).toEqual([["玩家概览", "查钱包", "游玩记录", "拥有物品"], ["打开后台"]]);
    expect(staffLabels(true, { mode: "broadcast" })).toEqual([["玩家概览", "打开后台"], ["代为退场", "免单结账"]]);
    expect(staffLabels(undefined, { mode: "broadcast", announcementKey: "checkout.refused" })).toEqual([
      ["玩家概览", "打开后台"],
      ["免单结账", "游玩记录"],
    ]);

    // Custom aliases and default Chinese names both resolve to the canonical runtime command
    expect(parseQqCommandText("/上机", undefined, { login: { label: "上机", aliases: ["开玩"] } })?.name).toBe("login");
    expect(parseQqCommandText("/开玩", undefined, { login: { label: "上机", aliases: ["开玩"] } })?.name).toBe("login");
    expect(parseQqCommandText("/账单")?.name).toBe("billing");
    expect(parseQqCommandText("/设备")?.name).toBe("show");
    expect(parseQqCommandText("/桌游")?.name).toBe("麻将列表");

    let createdSeq = 0;
    const calls: Array<{ method: string; url: string; body: any }> = [];
    const client = new QqBotOpenApiClient({
      appId: "11111111",
      clientSecret: "secret-panel",
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        if (url === "https://api.bot.qq.com/app/getAppAccessToken") {
          return new Response(JSON.stringify({ access_token: "panel-tok", expires_in: 7200 }), { status: 200 });
        }
        calls.push({ method, url, body });
        if (method === "GET" && url.includes("/v2/groups/GRP_WL/info")) {
          return new Response(JSON.stringify({ group_openid: "GRP_WL", group_name: "白名单测试群" }), { status: 200 });
        }
        if (method === "GET" && url.includes("/v2/groups/GRP_NO_WL/info")) {
          return new Response(JSON.stringify({ code: 11253, message: "应用无接口访问权限" }), { status: 403 });
        }
        if (method === "GET" && url.includes("scope=c2c")) {
          return new Response(JSON.stringify({
            records: [
              {
                panel_id: "p_c2c_player_old",
                scope: "c2c",
                target_type: "specific",
                panel: { items: [], remark: PRISM_QQ_PANEL_REMARKS.c2c_player },
              },
            ],
            is_end: true,
          }), { status: 200 });
        }
        if (method === "GET" && url.includes("scope=group")) {
          return new Response(JSON.stringify({
            records: [
              { panel_id: "p_group_all", scope: "group", target_type: "all", panel: { items: [], remark: PRISM_QQ_PANEL_REMARK } },
              { panel_id: "p_group_admin", scope: "group", target_type: "specific", panel: { items: [], remark: PRISM_QQ_PANEL_REMARKS.group_admin } },
            ],
            is_end: true,
          }), { status: 200 });
        }
        if (method === "GET" && url.endsWith("/v2/panels/p_c2c_player_old")) {
          return new Response(JSON.stringify({
            panel_id: "p_c2c_player_old",
            scope: "c2c",
            target_type: "specific",
            user_openids: ["U_OLD", "U_KEEP"],
            panel: { items: [], remark: PRISM_QQ_PANEL_REMARKS.c2c_player },
          }), { status: 200 });
        }
        if (method === "POST" && url.endsWith("/v2/panels")) {
          createdSeq += 1;
          return new Response(JSON.stringify({ panel_id: `p_created_${createdSeq}` }), { status: 200 });
        }
        if (method === "PUT" && url.includes("/v2/panels/")) {
          return new Response(JSON.stringify({ version: 2 }), { status: 200 });
        }
        if (method === "DELETE" && url.includes("/v2/panels/")) {
          return new Response(JSON.stringify({}), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      }) as unknown as typeof fetch,
    });

    // getGroupInfo returns group_name when whitelisted, and null silently on 11253.
    expect((await client.getGroupInfo("GRP_WL"))?.group_name).toBe("白名单测试群");
    expect(await client.getGroupInfo("GRP_NO_WL")).toBeNull();

    const synced = await syncQqBotCommandPanels(client, {
      playerCommands: "all",
      staffCommands: true,
      playerGroupOpenIds: ["GRP_NAMED_1"],
      adminGroupOpenIds: [], // triggers deletion of stale p_group_admin
      c2cPlayerOpenIds: ["U_KEEP", "U_NEW", "U_STAFF"], // U_STAFF should be deduplicated into staff panel only
      c2cStaffOpenIds: ["U_STAFF"],
      shopWebUrl: "https://prism.test/t/shop1",
      merchantWebUrl: "https://prism.test/merchant/shop1/players",
    });
    expect(synced).toEqual([
      { scope: "c2c", targetType: "all", tier: "c2c_unbound", panelId: "p_created_1", action: "created" },
      { scope: "c2c", targetType: "specific", tier: "c2c_player", panelId: "p_c2c_player_old", action: "updated", targetCount: 2 },
      { scope: "c2c", targetType: "specific", tier: "c2c_staff", panelId: "p_created_2", action: "created", targetCount: 1 },
      { scope: "group", targetType: "all", tier: "group_player", panelId: "p_group_all", action: "updated" },
      { scope: "group", targetType: "specific", tier: "group_admin", panelId: "p_group_admin", action: "deleted", targetCount: 0 },
    ]);

    // When defaultGroupRole is "player" (the default), disabledGroupOpenIds gets a `specific` `group_disabled` panel.
    const playerDefaultWithMuted = await syncQqBotCommandPanels(client, {
      playerCommands: "all",
      staffCommands: true,
      defaultGroupRole: "player",
      playerGroupOpenIds: ["GRP_NAMED_1"],
      adminGroupOpenIds: [],
      disabledGroupOpenIds: ["GRP_MUTED"],
      c2cPlayerOpenIds: [],
      c2cStaffOpenIds: [],
      shopWebUrl: "https://prism.test/t/shop1",
    });
    expect(playerDefaultWithMuted.some((e) => e.scope === "group" && e.targetType === "all" && e.tier === "group_player")).toBe(true);
    expect(playerDefaultWithMuted.some((e) => e.scope === "group" && e.targetType === "specific" && e.tier === "group_disabled" && e.targetCount === 1)).toBe(true);

    // When defaultGroupRole is "disabled", `group/all` uses `group_disabled` and allowlisted player groups get a `specific` `group_player` panel.
    const disabledDefaultSynced = await syncQqBotCommandPanels(client, {
      playerCommands: "all",
      staffCommands: true,
      defaultGroupRole: "disabled",
      playerGroupOpenIds: ["GRP_NAMED_1"],
      adminGroupOpenIds: [],
      disabledGroupOpenIds: ["GRP_MUTED"],
      c2cPlayerOpenIds: [],
      c2cStaffOpenIds: [],
      shopWebUrl: "https://prism.test/t/shop1",
    });
    expect(disabledDefaultSynced.some((e) => e.scope === "group" && e.targetType === "all" && e.tier === "group_disabled")).toBe(true);
    expect(disabledDefaultSynced.some((e) => e.scope === "group" && e.targetType === "specific" && e.tier === "group_player" && e.targetCount === 1)).toBe(true);
    expect(disabledDefaultSynced.some((e) => e.scope === "group" && e.targetType === "specific" && e.tier === "group_disabled")).toBe(false);

    // Unified reply-group role routing: empty replyGroups defaults globally to `player`;
    // exact rules override wildcard `*`, and `disabled` groups are tracked for `group_disabled` panel tier.
    const emptyRouting = resolveQqGroupPanelRouting(createDefaultBotConfigV2("qq_official"), ["G1", "G2"]);
    expect(emptyRouting.defaultRole).toBe("player");
    expect(emptyRouting.roleForGroup("G1")).toBe("player");

    const mixedRouting = resolveQqGroupPanelRouting(
      parseBotConfigV2({
        version: 2,
        entryPricing: { mode: "none", targetId: null },
        door: { passwordOnEntry: false, resourceId: null },
        connection: { adapter: "qq_official", qqOfficial: { appId: "123" } },
        access: {
          defaultRole: "player",
          defaultCommandPreset: "all",
          staffCommands: true,
          defaultIgnorePrivacy: false,
          chats: {
            "qqbot:G_ADMIN": { role: "admin" },
            "qqbot:G_MUTED": { role: "disabled" },
          },
        },
        commands: { defaultTemplates: {} },
        broadcasts: { idleReminderMinutes: 5, profiles: [] },
      }),
      ["G_ADMIN", "G_MUTED", "G_WILD", "g-missing-not-matched"],
    );
    expect(mixedRouting.defaultRole).toBe("player");
    expect(mixedRouting.adminGroupOpenIds).toEqual(["G_ADMIN"]);
    expect(mixedRouting.disabledGroupOpenIds).toEqual(["G_MUTED"]);
    expect(mixedRouting.playerGroupOpenIds).toEqual(["G_WILD", "g-missing-not-matched"]);

    // Disabled panel audience stays clean and optional link item is supported.
    const disabledItems = buildPrismQqPanelItems({
      audience: "disabled",
      linkItem: { name: "打开店铺网页", desc: "网页自助入场", url: "https://prism.test/t/shop1" },
    });
    expect(disabledItems.at(-1)).toMatchObject({ type: "link", link: "https://prism.test/t/shop1" });

    // Verify target diffing on existing c2c_player panel: adds U_NEW, removes U_OLD.
    expect(calls.some((c) =>
      c.method === "PUT" &&
      c.url.endsWith("/v2/panels/p_c2c_player_old/target") &&
      c.body.op === "add" &&
      JSON.stringify(c.body.user_openids) === JSON.stringify(["U_NEW"]),
    )).toBe(true);
    expect(calls.some((c) =>
      c.method === "PUT" &&
      c.url.endsWith("/v2/panels/p_c2c_player_old/target") &&
      c.body.op === "del" &&
      JSON.stringify(c.body.user_openids) === JSON.stringify(["U_OLD"]),
    )).toBe(true);
    // Verify staff panel was created with U_STAFF and without only_admin.
    const staffCreate = calls.find((c) => c.method === "POST" && c.url.endsWith("/v2/panels") && c.body.target_type === "specific");
    expect(staffCreate?.body.user_openids).toEqual(["U_STAFF"]);
    expect(staffCreate?.body.panel.items.every((item: any) => item.only_admin === undefined)).toBe(true);
    expect(calls.some((c) => c.method === "DELETE" && c.url.endsWith("/v2/panels/p_group_admin"))).toBe(true);

    // Two-phase delete-before-add ordering: when moving G_MOVE from group_admin to group_player,
    // all `op: "del"` calls MUST execute before any `op: "add"` calls; defaultRole="disabled" puts c2c/all in disabled mode.
    const migrationCalls: Array<{ method: string; url: string; body: any }> = [];
    const migrationClient = new QqBotOpenApiClient({
      appId: "22222223",
      clientSecret: "DG5g3B4j9X2KOErG",
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        migrationCalls.push({ method, url, body });
        if (url.includes("/getAppAccessToken")) {
          return new Response(JSON.stringify({ access_token: "panel-tok-2", expires_in: "7200" }), { status: 200 });
        }
        if (method === "GET" && url.includes("scope=group")) {
          return new Response(JSON.stringify({
            records: [
              { panel_id: "p_g_player", scope: "group", target_type: "specific", panel: { items: [], remark: PRISM_QQ_PANEL_REMARKS.group_player } },
              { panel_id: "p_g_admin", scope: "group", target_type: "specific", panel: { items: [], remark: PRISM_QQ_PANEL_REMARKS.group_admin } },
            ],
            is_end: true,
          }), { status: 200 });
        }
        if (method === "GET" && url.includes("scope=c2c")) {
          return new Response(JSON.stringify({ records: [], is_end: true }), { status: 200 });
        }
        if (method === "GET" && url.endsWith("/v2/panels/p_g_player")) {
          return new Response(JSON.stringify({
            panel_id: "p_g_player",
            scope: "group",
            target_type: "specific",
            group_openids: ["G_KEEP"],
            panel: { items: [], remark: PRISM_QQ_PANEL_REMARKS.group_player },
          }), { status: 200 });
        }
        if (method === "GET" && url.endsWith("/v2/panels/p_g_admin")) {
          return new Response(JSON.stringify({
            panel_id: "p_g_admin",
            scope: "group",
            target_type: "specific",
            group_openids: ["G_MOVE", "G_STAY_ADMIN"],
            panel: { items: [], remark: PRISM_QQ_PANEL_REMARKS.group_admin },
          }), { status: 200 });
        }
        if (method === "POST" && url.endsWith("/v2/panels")) {
          return new Response(JSON.stringify({ panel_id: "p_c2c_disabled_all" }), { status: 200 });
        }
        return new Response(JSON.stringify({ version: 2 }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    await syncQqBotCommandPanels(migrationClient, {
      scopes: ["group", "c2c"],
      defaultGroupRole: "disabled",
      playerGroupOpenIds: ["G_KEEP", "G_MOVE"],
      adminGroupOpenIds: ["G_STAY_ADMIN"],
      shopWebUrl: "https://prism.test/t/shop1",
    });
    const delIndex = migrationCalls.findIndex(
      (c) => c.method === "PUT" && c.url.endsWith("/v2/panels/p_g_admin/target") && c.body?.op === "del",
    );
    const addIndex = migrationCalls.findIndex(
      (c) => c.method === "PUT" && c.url.endsWith("/v2/panels/p_g_player/target") && c.body?.op === "add",
    );
    expect(delIndex).toBeGreaterThan(-1);
    expect(addIndex).toBeGreaterThan(delIndex);
    const c2cDisabledCreate = migrationCalls.find(
      (c) => c.method === "POST" && c.url.endsWith("/v2/panels") && c.body?.scope === "c2c" && c.body?.target_type === "all",
    );
    expect(c2cDisabledCreate?.body?.panel?.items?.some((i: any) => i.type === "cmd")).toBe(false);
    expect(c2cDisabledCreate?.body?.panel?.items?.[0]?.type).toBe("link");
  });

  it("buildQqQuickActionsKeyboard respects defaults, custom ordering, empty disable, dedup, and width-aware packing", () => {
    // Default quickActions is empty (no global 7-button spam unless merchant configures or scene provides buttons).
    expect(buildQqQuickActionsKeyboard({ isPrivate: false, playerCommands: "all" })).toBeUndefined();

    // Explicit quickActions pack compactly and omit the currently executed command (`currentCommandId`).
    const def = buildQqQuickActionsKeyboard({
      quickActions: ["list", "show", "table.list", "login", "logout", "billing"],
      isPrivate: false,
      playerCommands: "all",
      currentCommandId: "list",
    });
    expect(def && "content" in def).toBe(true);
    if (def && "content" in def) {
      const flatIds = def.content.rows.flatMap((r) => r.buttons.map((b) => b.id));
      expect(flatIds).not.toContain("list");
      expect(flatIds).toEqual(["show", "table.list", "login", "logout", "billing"]);
    }

    // Custom selection & ordering + staff-only filtering.
    const customPlayer = buildQqQuickActionsKeyboard({
      quickActions: ["billing", "events", "wallet", "login"],
      isPrivate: true,
      isStaff: false,
      playerCommands: "all",
    });
    if (customPlayer && "content" in customPlayer) {
      // Non-staff C2C hides both `events` (staffOnly) and `login` (requiresEffect).
      expect(customPlayer.content.rows.map((r) => r.buttons.map((b) => b.id))).toEqual([
        ["billing", "wallet"],
      ]);
    }

    const customStaff = buildQqQuickActionsKeyboard({
      quickActions: ["billing", "events", "wallet", "login"],
      isPrivate: true,
      isStaff: true,
      playerCommands: "readonly",
    });
    if (customStaff && "content" in customStaff) {
      // Staff DM keeps both `events` and `login` in exact configured order without truncation.
      expect(customStaff.content.rows.flatMap((r) => r.buttons.map((b) => b.id))).toEqual([
        "billing",
        "events",
        "wallet",
        "login",
      ]);
    }

    // Empty array disables quick action buttons completely.
    expect(buildQqQuickActionsKeyboard({ quickActions: [], isPrivate: false })).toBeUndefined();

    // Width-aware packing keeps wide URL buttons from being cramped into 3-4 column rows.
    const packedRows = packQqButtonsIntoRows([
      {
        id: "wal",
        render_data: { label: "查钱包", visited_label: "查钱包", style: 0 },
        action: { type: 1, permission: { type: 2 }, data: "cmd:/wallet" },
      },
      urlButton("web", "打开店铺网页", "https://prism.test/t/shop"),
    ]);
    expect(packedRows.length).toBeGreaterThanOrEqual(1);
    const webRow = packedRows.find((r) => r.buttons.some((b) => b.id === "web"));
    expect(webRow && webRow.buttons.length <= 2).toBe(true);

    // Semantic deduplication unifies alias commands & URLs across prefix buttons and quick actions.
    const deduped = buildQqQuickActionsKeyboard({
      quickActions: ["wallet", "billing"],
      isPrivate: false,
      playerCommands: "all",
      prefixButtons: [
        {
          id: "prefix_wal",
          render_data: { label: "查看钱包", visited_label: "查看钱包", style: 0 },
          action: { type: 1, permission: { type: 2 }, data: "cmd:/钱包" },
        },
      ],
    });
    if (deduped && "content" in deduped) {
      const ids = deduped.content.rows.flatMap((r) => r.buttons.map((b) => b.id));
      expect(ids).toEqual(["prefix_wal", "billing"]);
    }
    expect(qqButtonDedupKey({
      id: "b1",
      render_data: { label: "钱包", visited_label: "钱包", style: 0 },
      action: { type: 1, permission: { type: 2 }, data: "cmd:/钱包" },
    })).toBe(qqButtonDedupKey({
      id: "b2",
      render_data: { label: "Wallet", visited_label: "Wallet", style: 0 },
      action: { type: 1, permission: { type: 2 }, data: "cmd:/wallet" },
    }));
  });

  it("deduplicates across isolates via D1, separates device_state from config, persists chat remarks via merchant API and rejects removed /group.name, respects privacy mode, delivers idle/maintenance, and refuses ambiguous staff targets", async () => {
    const { sqlite, app, env, call } = await fixture();
    const appId = "33333333";
    const clientSecret = "DG5g3B4j9X2KOErG";

    // Bind owner-user as shop staff (with QQ identity) and create two players with the same display_name.
    sqlite.run("INSERT INTO players(shop_id,id,status,privacy_mode,created_at) VALUES ('shop','p-staff','active',0,?)", [NOW]);
    sqlite.run("INSERT INTO player_identities(shop_id,player_id,provider,subject,created_at) VALUES ('shop','p-staff','web-account','owner-user',?)", [NOW]);
    sqlite.run("INSERT INTO player_identities(shop_id,player_id,provider,subject,names_json,created_at) VALUES ('shop','p-staff','qqbot','STAFF_OPENID',?,?)", [JSON.stringify({ default: "店长QQ" }), NOW]);
    sqlite.run("INSERT INTO players(shop_id,id,status,privacy_mode,created_at) VALUES ('shop','p-dup-1','active',1,?)", [NOW]);
    sqlite.run("INSERT INTO players(shop_id,id,status,privacy_mode,created_at) VALUES ('shop','p-dup-2','active',0,?)", [NOW]);
    sqlite.run("INSERT INTO player_identities(shop_id,player_id,provider,subject,names_json,created_at) VALUES ('shop','p-dup-1','qqbot','DUP_1',?,?), ('shop','p-dup-2','qqbot','DUP_2',?,?)", [JSON.stringify({ default: "同名玩家" }), NOW, JSON.stringify({ default: "同名玩家" }), NOW]);
    // Enable shop-wide privacy mode under the real `player.privacy` setting key.
    sqlite.run(
      "INSERT INTO app_settings(shop_id,key,value_json,updated_at) VALUES ('shop','player.privacy',?,?)",
      [JSON.stringify({ enabled: true }), NOW],
    );

    const created = await call("POST", "/api/v1/merchant/bots", OWNER, {
      shopId: "shop",
      name: "审计测试机器人",
      adapter: "qq_official",
      config: parseBotConfigV2({
        adapter: "qq_official",
        qqOfficial: { appId, sandbox: false },
        announceGroups: [
          {
            id: "group-privacy",
            name: "玩家播报群",
            to: ["qqbot:GROUP_PRIVACY"],
            events: {
              "session.started": { on: true, sources: ["page", "system"] },
              "idle.reminder": { on: true, sources: ["page", "system"] },
              "platform.maintenance": { on: true, sources: ["page", "system"] },
            },
            templates: {},
            ignorePrivacyMode: false,
          },
          {
            id: "group-staff",
            name: "店员播报群",
            to: ["qqbot:GROUP_STAFF_UNMASKED"],
            events: {
              "session.started": { on: true, sources: ["page"] },
            },
            templates: {},
            ignorePrivacyMode: true,
          },
        ],
      }),
      qqOfficialSecret: clientSecret,
    });
    expect(created.status).toBe(201);
    const machine = created.body.bot;
    const webhookPath = `/integration/qq-bot/${machine.publicId}`;

    const sent: Array<{ url: string; body: any }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://api.bot.qq.com/app/getAppAccessToken") {
        return new Response(JSON.stringify({ access_token: "audit-tok", expires_in: "7200" }), { status: 200 });
      }
      if (url.includes("/v2/groups/") && url.endsWith("/info")) {
        return new Response(JSON.stringify({ code: 11253, message: "no perm" }), { status: 403 });
      }
      if (url.includes("/v2/panels")) {
        return new Response(JSON.stringify({ records: [], is_end: true, panel_id: "p_1" }), { status: 200 });
      }
      sent.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
      return new Response(JSON.stringify({ id: "msg-ok", timestamp: NOW }), { status: 200 });
    }) as unknown as typeof fetch;

    const sendSigned = async (payload: Record<string, unknown>) => {
      const raw = JSON.stringify(payload);
      const ts = freshTs();
      const sig = signTestWebhook(clientSecret, ts, raw);
      return app.fetch(
        new Request(`https://prism.test${webhookPath}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-bot-appid": appId,
            "x-signature-timestamp": ts,
            "x-signature-ed25519": sig,
          },
          body: raw,
        }),
        env,
      );
    };

    // 1. Cross-isolate deduplication: clear in-memory cache between retries — D1 still blocks the duplicate.
    const pingEvent = {
      op: 0,
      id: "evt-dedup-1",
      t: "GROUP_AT_MESSAGE_CREATE",
      d: {
        id: "MSG_DEDUP_1",
        group_openid: "GROUP_OBSERVED_1",
        content: "/list",
        author: { id: "STAFF_OPENID", member_openid: "STAFF_OPENID" },
      },
    };
    expect((await sendSigned(pingEvent)).status).toBe(200);
    const countAfterFirst = sent.length;
    expect(countAfterFirst).toBe(1);
    clearQqSeenEvents(); // simulate a different Worker isolate
    expect((await sendSigned(pingEvent)).status).toBe(200);
    expect(sent.length).toBe(countAfterFirst);

    // 2. Runtime observed group lives in `shop_bot_state` (`qq_groups`), NOT in `shop_bots.config_json`,
    //    yet is surfaced in the bot-scoped chat directory (/api/v1/merchant/bots/:id/chats).
    const capRowBefore = sqlite
      .query("SELECT config_json FROM shop_bots WHERE shop_id = 'shop' AND id = ?")
      .get(machine.id) as { config_json: string };
    expect("qqbot:GROUP_OBSERVED_1" in (JSON.parse(capRowBefore.config_json).access?.chats ?? {})).toBe(false);
    const stateRow = sqlite
      .query("SELECT value_json FROM shop_bot_state WHERE shop_id = 'shop' AND bot_id = ? AND key = 'qq_groups'")
      .get(machine.id) as { value_json: string } | null;
    expect(stateRow).not.toBeNull();
    expect(JSON.parse(stateRow!.value_json).groups.some((g: { groupOpenId: string }) => g.groupOpenId === "GROUP_OBSERVED_1")).toBe(true);

    const listed = await call("GET", "/api/v1/merchant/bots?shopId=shop", OWNER);
    const presented = listed.body.bots.find((m: { id: string }) => m.id === machine.id);
    expect(presented.botLastUsedAt).toBeTruthy();
    const botChatsRes = await call("GET", `/api/v1/merchant/bots/${machine.id}/chats`, OWNER);
    expect(botChatsRes.status).toBe(200);
    expect(botChatsRes.body.chats.some((c: { channel: string }) => c.channel === "qqbot:GROUP_OBSERVED_1")).toBe(true);

    // 3. Removed `/group.name` does not modify `bot.chats`; remarks are edited via merchant `/bot-chats`, writing `bot.chats.changed`,
    //    and standalone `shop_bots` bot name resolves properly in `/api/v1/merchant/events`.
    const beforeRenameEvents = (
      sqlite.query("SELECT COUNT(*) AS n FROM shop_events WHERE shop_id = 'shop' AND name = 'bot.chats.changed'").get() as { n: number }
    ).n;
    const renameRes = await sendSigned({
      op: 0,
      id: "evt-group-name-1",
      t: "GROUP_AT_MESSAGE_CREATE",
      d: {
        id: "MSG_GROUP_NAME_1",
        group_openid: "GROUP_OBSERVED_1",
        content: "/group.name 一号店大群",
        author: { id: "STAFF_OPENID", member_openid: "STAFF_OPENID" },
      },
    });
    expect(renameRes.status).toBe(200);
    expect(
      (sqlite.query("SELECT COUNT(*) AS n FROM shop_events WHERE shop_id = 'shop' AND name = 'bot.chats.changed'").get() as { n: number }).n,
    ).toBe(beforeRenameEvents);

    const putRemarkRes = await call("PUT", `/api/v1/merchant/bot-chats?shopId=shop&botId=${machine.id}`, OWNER, {
      chats: [{ channel: "qqbot:GROUP_OBSERVED_1", name: "一号店大群" }],
    });
    expect(putRemarkRes.status).toBe(200);
    const afterRenameEvents = (
      sqlite.query("SELECT COUNT(*) AS n FROM shop_events WHERE shop_id = 'shop' AND name = 'bot.chats.changed'").get() as { n: number }
    ).n;
    expect(afterRenameEvents).toBe(beforeRenameEvents + 1);
    const chatsAfterRename = await call("GET", `/api/v1/merchant/bot-chats?shopId=shop&botId=${machine.id}`, OWNER);
    expect(chatsAfterRename.status).toBe(200);
    expect(chatsAfterRename.body.chats.find((c: { channel: string; remark?: string }) => c.channel === "qqbot:GROUP_OBSERVED_1")?.remark).toBe("一号店大群");

    const opEventsRes = await call("GET", "/api/v1/merchant/events?shopId=shop&limit=20", OWNER);
    expect(opEventsRes.status).toBe(200);
    const botCmdEvt = (opEventsRes.body.events as Array<{ name: string; device?: { id: string; name: string | null } | null }>).find(
      (evt) => evt.name === "bot.command" && evt.device?.id === machine.id,
    );
    expect(botCmdEvt?.device?.name).toBe("审计测试机器人");

    // 4. Privacy mode (`player.privacy`) masks player names unless `ignorePrivacyMode` is true.
    const beforePrivacy = sent.length;
    await deliverQqOfficialAnnouncements(env, "shop", {
      key: "session.started",
      resourceId: "res-1",
      resourceName: "门口二维码",
      player: {
        playerId: "p-dup-1",
        displayName: "同名玩家",
        identities: [{ provider: "qqbot", subject: "SECRET_USER", name: "隐私昵称" }],
        privacyMode: true,
      },
      via: "page",
      values: { plan: "基础方案" },
    });
    const privacyMsgs = sent.slice(beforePrivacy);
    const maskedMsg = privacyMsgs.find((m) => m.url.includes("/GROUP_PRIVACY/"));
    const unmaskedMsg = privacyMsgs.find((m) => m.url.includes("/GROUP_STAFF_UNMASKED/"));
    expect(maskedMsg?.body.markdown.content).not.toContain("同名玩家");
    expect(maskedMsg?.body.markdown.content).not.toContain("隐私昵称");
    expect(maskedMsg?.body.markdown.content).toContain("玩家");
    expect(unmaskedMsg?.body.markdown.content).toContain("**隐私昵称**");
    expect(unmaskedMsg?.body.markdown.content).not.toContain("p-dup-1");

    // 5. Idle reminder & platform maintenance delivery.
    const beforeSys = sent.length;
    await deliverQqOfficialIdleReminders(env, "shop", [
      { reason: "device_idle", at: Date.now() + 5 * 60_000, devices: [{ name: "舞萌1号" }] },
    ]);
    await deliverQqOfficialMaintenance(env, "shop", {
      stage: "ahead",
      minutes: 5,
      expectedMinutes: 10,
    });
    const sysMsgs = sent.slice(beforeSys);
    expect(sysMsgs.some((m) => m.body.markdown.content.includes("舞萌1号"))).toBe(true);
    expect(sysMsgs.some((m) => m.body.markdown.content.includes("维护"))).toBe(true);

    // 6. Staff command targeting an ambiguous display_name refuses with clickable candidate playerId tags.
    const beforeAmbig = sent.length;
    const ambigRes = await sendSigned({
      op: 0,
      id: "evt-ambig-1",
      t: "C2C_MESSAGE_CREATE",
      d: {
        id: "MSG_AMBIG_1",
        content: "/add 同名玩家 10",
        author: { id: "STAFF_OPENID", user_openid: "STAFF_OPENID" },
      },
    });
    expect(ambigRes.status).toBe(200);
    const ambigReplies = sent.slice(beforeAmbig).filter((m) => m.body?.msg_type !== 6);
    expect(ambigReplies.length).toBe(1);
    expect(ambigReplies[0]!.body.markdown.content).toContain("存在多位同名玩家");
    expect(ambigReplies[0]!.body.markdown.content).toContain("p-dup-1");
    expect(ambigReplies[0]!.body.markdown.content).toContain("p-dup-2");
    expect(ambigReplies[0]!.body.markdown.content).toContain(encodeURIComponent("/billing p-dup-1"));
  });

  it("supports staff offline player overview, filtered /events, admin-group broadcast quick actions, player quick actions, and URL-button fallback", async () => {
    const { sqlite, app, env, call } = await fixture();
    const appId = "44444444";
    const clientSecret = "DG5g3B4j9X2KOErG";

    // Seed staff + a player who is currently offline (with wallet balance and recent events).
    sqlite.run("INSERT INTO players(shop_id,id,status,privacy_mode,created_at) VALUES ('shop','p-staff','active',0,?)", [NOW]);
    sqlite.run("INSERT INTO player_identities(shop_id,player_id,provider,subject,created_at) VALUES ('shop','p-staff','web-account','owner-user',?)", [NOW]);
    sqlite.run("INSERT INTO player_identities(shop_id,player_id,provider,subject,names_json,created_at) VALUES ('shop','p-staff','qqbot','STAFF_OPENID',?,?)", [JSON.stringify({ default: "店长" }), NOW]);

    sqlite.run("INSERT INTO players(shop_id,id,status,privacy_mode,created_at) VALUES ('shop','p-guest','active',0,?)", [NOW]);
    sqlite.run(
      "INSERT INTO player_identities(shop_id,player_id,provider,subject,names_json,created_at) VALUES ('shop','p-guest','qqbot','GUEST_OPENID',?,?)",
      [JSON.stringify({ default: "路人昵称", "group:GRP_PLAYER": "玩家群名片" }), NOW],
    );
    sqlite.run(
      "INSERT INTO asset_holdings(shop_id,id,player_id,asset_type,asset_code,quantity) VALUES ('shop','h-1','p-guest','currency','paid',2500)",
    );
    // Insert recent checkout.settled (in cents: 1500 = 15 猫粮) and checkout.refused events.
    sqlite.run(
      `INSERT INTO shop_events(shop_id,id,device_id,capability,kind,name,origin,player_id,payload_json,occurred_at)
       VALUES
       ('shop','ev-settled','bot-1','shop','signal','checkout.settled','platform','p-guest',?,?),
       ('shop','ev-refused','bot-1','shop','signal','checkout.refused','platform','p-guest',?,?)`,
      [
        JSON.stringify({ total: 1500 }),
        new Date(Date.now() - 120_000).toISOString(),
        JSON.stringify({ code: "INSUFFICIENT_BALANCE" }),
        new Date(Date.now() - 60_000).toISOString(),
      ],
    );

    const created = await call("POST", "/api/v1/merchant/bots", OWNER, {
      shopId: "shop",
      name: "全功能交互机器人",
      adapter: "qq_official",
      config: parseBotConfigV2({
        adapter: "qq_official",
        qqOfficial: {
          appId,
          sandbox: false,
          knownGroups: [
            { groupOpenId: "GRP_ADMIN", name: "管理群", showAdminCommands: true },
            { groupOpenId: "GRP_PLAYER", name: "玩家群", showAdminCommands: false },
          ],
        },
        announceGroups: groupsOf([
          {
            events: ["session.started", "checkout.refused"],
            sources: ["page"],
            to: ["qqbot:GRP_ADMIN", "qqbot:GRP_PLAYER", "qqbot:private:STAFF_OPENID"],
          },
        ]),
      }),
      qqOfficialSecret: clientSecret,
    });
    expect(created.status).toBe(201);
    const machine = created.body.bot;
    const webhookPath = `/integration/qq-bot/${machine.publicId}`;

    const sent: Array<{ url: string; body: any }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://api.bot.qq.com/app/getAppAccessToken") {
        return new Response(JSON.stringify({ access_token: "ux-tok", expires_in: "7200" }), { status: 200 });
      }
      if (url.includes("/v2/groups/") && url.endsWith("/info")) {
        return new Response(JSON.stringify({ code: 11253, message: "no perm" }), { status: 403 });
      }
      sent.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
      return new Response(JSON.stringify({ id: "msg-ok", timestamp: NOW }), { status: 200 });
    }) as unknown as typeof fetch;

    const sendSigned = async (payload: Record<string, unknown>) => {
      const raw = JSON.stringify(payload);
      const ts = freshTs();
      const sig = signTestWebhook(clientSecret, ts, raw);
      return app.fetch(
        new Request(`https://prism.test${webhookPath}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-bot-appid": appId,
            "x-signature-timestamp": ts,
            "x-signature-ed25519": sig,
          },
          body: raw,
        }),
        env,
      );
    };

    // 1. Staff queries an OFFLINE player via `/billing p-guest` -> gets Staff Player Overview Card + offline buttons + pre-filled inputs!
    const beforeOverview = sent.length;
    await sendSigned({
      op: 0,
      id: "evt-staff-overview",
      t: "C2C_MESSAGE_CREATE",
      d: {
        id: "MSG_OVERVIEW",
        content: "/billing p-guest",
        author: { id: "STAFF_OPENID", user_openid: "STAFF_OPENID" },
      },
    });
    const overviewMsg = sent.slice(beforeOverview).find((m) => m.body?.msg_type === 2);
    expect(overviewMsg?.body.markdown.content).toContain("### 👤 玩家概览");
    expect(overviewMsg?.body.markdown.content).not.toContain("· Arcade");
    expect(overviewMsg?.body.markdown.content).not.toContain("\n> ");
    expect(overviewMsg?.body.markdown.content).not.toContain("***");
    expect(overviewMsg?.body.markdown.content).toContain("不在店");
    expect(overviewMsg?.body.markdown.content).toContain("25 猫粮");
    expect(overviewMsg?.body.markdown.content).toContain(encodeURIComponent("/add p-guest "));
    expect(overviewMsg?.body.markdown.content).toContain(encodeURIComponent("/del p-guest "));
    expect(overviewMsg?.body.markdown.content).not.toContain(encodeURIComponent("/table.join p-guest"));
    expect(overviewMsg?.body.markdown.content).not.toContain("打开后台");
    const overviewButtons = (overviewMsg?.body.keyboard?.content?.rows ?? []).flatMap((r: any) => r.buttons);
    expect(overviewButtons.some((b: any) => b.action.data === "cmd:/login p-guest")).toBe(true);
    expect(overviewButtons.some((b: any) => b.action.data === "cmd:/wallet p-guest")).toBe(true);
    expect(overviewButtons.some((b: any) => b.action.type === 0 && b.action.data === "https://prism.test/merchant/shop-code/players?player=p-guest")).toBe(true);

    // 2. Staff `/events` includes `checkout.refused` + `checkout.settled` (in yuan: 15 猫粮) + filter buttons + staff workbench bar.
    const beforeEvents = sent.length;
    await sendSigned({
      op: 0,
      id: "evt-staff-events-all",
      t: "GROUP_AT_MESSAGE_CREATE",
      d: {
        id: "MSG_EVENTS_ALL",
        group_openid: "GRP_ADMIN",
        content: "/events",
        author: { id: "STAFF_OPENID", member_openid: "STAFF_OPENID" },
      },
    });
    const eventsAllMsg = sent.slice(beforeEvents).find((m) => m.body?.msg_type === 2);
    expect(eventsAllMsg?.body.markdown.content).toContain("### 📋 近期动态");
    expect(eventsAllMsg?.body.markdown.content).not.toContain("· Arcade");
    expect(eventsAllMsg?.body.markdown.content).toContain("15 猫粮");
    expect(eventsAllMsg?.body.markdown.content).toContain("余额不足");
    expect(eventsAllMsg?.body.markdown.content).toContain(encodeURIComponent("/billing p-guest"));
    expect(eventsAllMsg?.body.markdown.content).toContain("店员常用");
    const evRows = eventsAllMsg?.body.keyboard?.content?.rows ?? [];
    expect(evRows[0]?.buttons.length).toBeLessThanOrEqual(3);
    expect(evRows.flatMap((r: any) => r.buttons).map((b: any) => b.id)).toEqual(["ev_all", "ev_leave", "ev_refused", "ev_list"]);

    // Filter `/events 异常` returns only refused events.
    const beforeRefused = sent.length;
    await sendSigned({
      op: 0,
      id: "evt-staff-events-refused",
      t: "GROUP_AT_MESSAGE_CREATE",
      d: {
        id: "MSG_EVENTS_REFUSED",
        group_openid: "GRP_ADMIN",
        content: "/events 异常",
        author: { id: "STAFF_OPENID", member_openid: "STAFF_OPENID" },
      },
    });
    const eventsRefusedMsg = sent.slice(beforeRefused).find((m) => m.body?.msg_type === 2);
    expect(eventsRefusedMsg?.body.markdown.content).toContain("异常 / 被拒绝");
    expect(eventsRefusedMsg?.body.markdown.content).toContain("余额不足");
    expect(eventsRefusedMsg?.body.markdown.content).not.toContain("15 猫粮");

    // 3. Proactive broadcast attaches staff quick actions & buttons to admin group & staff DM, but NEVER to player group.
    const beforeBroadcast = sent.length;
    await deliverQqOfficialAnnouncements(env, "shop", {
      key: "session.started",
      resourceId: "res-1",
      resourceName: "门口二维码",
      player: {
        playerId: "p-guest",
        displayName: "路人昵称",
        identities: [{ provider: "qqbot", subject: "GUEST_OPENID", names: { default: "路人昵称", "group:GRP_PLAYER": "玩家群名片" } }],
      },
      via: "page",
      values: { plan: "基础方案" },
    });
    const broadcastMsgs = sent.slice(beforeBroadcast);
    const adminGrpMsg = broadcastMsgs.find((m) => m.url.includes("/GRP_ADMIN/"));
    const playerGrpMsg = broadcastMsgs.find((m) => m.url.includes("/GRP_PLAYER/"));
    const staffDmMsg = broadcastMsgs.find((m) => m.url.includes("/STAFF_OPENID/"));

    expect(adminGrpMsg?.body.markdown.content).toContain("店员操作");
    expect(adminGrpMsg?.body.markdown.content).toContain(encodeURIComponent("/add p-guest "));
    const adminGrpButtons = (adminGrpMsg?.body.keyboard?.content?.rows ?? []).flatMap((r: any) => r.buttons);
    expect(adminGrpButtons.some((b: any) => b.action.data === "cmd:/logout p-guest")).toBe(true);
    expect(adminGrpButtons.some((b: any) => b.action.data === "cmd:/overwrite p-guest 0 店员免单")).toBe(true);
    expect(adminGrpButtons.some((b: any) => b.action.type === 0 && b.action.data === "https://prism.test/merchant/shop-code/players?player=p-guest")).toBe(true);
    expect(staffDmMsg?.body.markdown.content).toContain("店员操作");
    expect(staffDmMsg?.body.keyboard.content.rows[0].buttons.some((b: any) => b.action.data === "cmd:/billing p-guest")).toBe(true);
    expect(playerGrpMsg?.body.markdown.content).toContain("**玩家群名片**");
    expect(playerGrpMsg?.body.markdown.content).not.toContain("p-guest");
    expect(playerGrpMsg?.body.markdown.content).not.toContain("店员操作");
    expect(playerGrpMsg?.body.keyboard).toBeUndefined();

    // 4. Player /wallet gets crisp Markdown card (no blockquotes/dividers/self playerId), inline `/redeem` hint, and width-aware buttons.
    const beforeWallet = sent.length;
    await sendSigned({
      op: 0,
      id: "evt-guest-wallet",
      t: "GROUP_AT_MESSAGE_CREATE",
      d: {
        id: "MSG_GUEST_WALLET",
        group_openid: "GRP_PLAYER",
        content: "/wallet",
        author: { id: "GUEST_OPENID", member_openid: "GUEST_OPENID" },
      },
    });
    const guestWalletMsg = sent.slice(beforeWallet).find((m) => m.body?.msg_type === 2);
    expect(guestWalletMsg?.body.markdown.content).toContain("### 💰 钱包余额");
    expect(guestWalletMsg?.body.markdown.content).not.toContain("· Arcade");
    expect(guestWalletMsg?.body.markdown.content).not.toContain("\n> ");
    expect(guestWalletMsg?.body.markdown.content).not.toContain("***");
    expect(guestWalletMsg?.body.markdown.content).not.toContain("p-guest");
    expect(guestWalletMsg?.body.markdown.content).toContain(encodeURIComponent("/redeem "));
    const walletRows = guestWalletMsg?.body.keyboard?.content?.rows ?? [];
    const walletBtns = walletRows.flatMap((r: any) => r.buttons);
    expect(walletBtns.some((b: any) => b.id === "wal_billing")).toBe(true);
    expect(walletBtns.some((b: any) => b.id === "wal_web" && b.action.type === 0)).toBe(true);
    const webBtnRow = walletRows.find((r: any) => r.buttons.some((b: any) => b.id === "wal_web"));
    expect(webBtnRow && webBtnRow.buttons.length <= 2).toBe(true);

    // 5. QqBotOpenApiClient strips URL buttons (type=0) first while preserving callback buttons (type=1).
    const fbCalls: any[] = [];
    const fbClient = new QqBotOpenApiClient({
      appId: "55555555",
      clientSecret: "secret-url-fb",
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        if (url === "https://api.bot.qq.com/app/getAppAccessToken") {
          return new Response(JSON.stringify({ access_token: "url-fb-tok", expires_in: 7200 }), { status: 200 });
        }
        fbCalls.push(body);
        const hasUrlBtn = body?.keyboard?.content?.rows?.some((r: any) => r.buttons.some((b: any) => b.action.type === 0));
        if (hasUrlBtn) {
          return new Response(JSON.stringify({ code: 40034020, message: "url domain not whitelisted" }), { status: 400 });
        }
        return new Response(JSON.stringify({ id: "msg-url-fb-ok" }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    let fbSeq = 1;
    const fbRes = await fbClient.sendRichGroupMessage("GRP_URL_FB", {
      text: "fallback",
      markdown: "### 标题\n> 内容 · [打开后台](https://prism.test/merchant/shop-code/players?player=p-1)",
      keyboard: {
        content: {
          rows: [{
            buttons: [
              { id: "cb", render_data: { label: "查钱包", visited_label: "查钱包", style: 0 }, action: { type: 1, permission: { type: 2 }, data: "cmd:/wallet" } },
              { id: "url", render_data: { label: "打开后台", visited_label: "打开后台", style: 1 }, action: { type: 0, permission: { type: 2 }, data: "https://prism.test/merchant/shop-code/players?player=p-1" } },
            ],
          }],
        },
      },
      msgId: "MSG_URL_FB",
      nextSeq: () => fbSeq++,
    });
    expect(fbRes.id).toBe("msg-url-fb-ok");
    expect(fbCalls.length).toBe(2);
    expect(fbCalls[1]!.keyboard.content.rows[0].buttons.map((b: any) => b.id)).toEqual(["cb"]);
    expect(fbCalls[1]!.markdown.content).not.toContain("https://prism.test");
  });

  it("enforces binding policy allowlist on /bind without consuming code and reports remaining providers in all mode", async () => {
    const { sqlite, env, app, call } = await fixture();
    const appId = "66666666";
    const clientSecret = "secret-bind-policy-test-key";
    const webhookSecretTs = freshTs();

    const created = await call("POST", "/api/v1/merchant/bots", OWNER, {
      shopId: "shop",
      name: "QQ 官方机器人",
      adapter: "qq_official",
      config: parseBotConfigV2({ adapter: "qq_official", qqOfficial: { appId, sandbox: false } }),
      qqOfficialSecret: clientSecret,
    });
    expect(created.status).toBe(201);
    const webhookPath = `/integration/qq-bot/${created.body.bot.publicId}`;

    const sent: Array<{ url: string; body: any }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://api.bot.qq.com/app/getAppAccessToken") {
        return new Response(JSON.stringify({ access_token: "qq-bind-tok", expires_in: "7200" }), { status: 200 });
      }
      sent.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
      return new Response(JSON.stringify({ id: "ROBOT_BIND", timestamp: NOW }), { status: 200 });
    }) as unknown as typeof fetch;

    const sendGroupBind = async (msgId: string, userOpenId: string, code: string) => {
      const raw = JSON.stringify({
        op: 0,
        id: `evt-${msgId}`,
        t: "GROUP_AT_MESSAGE_CREATE",
        d: {
          id: msgId,
          group_openid: "GRP_BIND",
          content: `/bind ${code}`,
          author: { id: userOpenId, member_openid: userOpenId, username: "测试绑定" },
        },
      });
      return app.fetch(
        new Request(`https://prism.test${webhookPath}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-bot-appid": appId,
            "x-signature-timestamp": webhookSecretTs,
            "x-signature-ed25519": signTestWebhook(clientSecret, webhookSecretTs, raw),
          },
          body: raw,
        }),
        env,
      );
    };

    sqlite.run("INSERT INTO users(id,role,created_at,updated_at) VALUES ('u_bind','user',?,?)", [NOW, NOW]);
    const playerToken = "player-bind-tok";
    sqlite.run(
      "INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES ('auth_bind','u_bind',?,?)",
      [await sha256(playerToken), new Date(Date.now() + 86_400_000).toISOString()],
    );
    sqlite.run("UPDATE shop_billing_settings SET identity_binding_required=1 WHERE shop_id='shop'");

    // 1. Require discord only -> sending /bind on qqbot returns refusal and keeps binding code unconsumed.
    sqlite.run(
      "INSERT OR REPLACE INTO app_settings(shop_id,key,value_json,updated_at) VALUES ('shop','player.binding_policy',?,?)",
      [JSON.stringify({ providers: ["discord"], mode: "any" }), NOW],
    );
    const code1Res = await call("POST", "/api/v1/shops/shop-code/platform-binding", playerToken);
    expect(code1Res.status).toBe(200);
    const code1 = code1Res.body.code as string;

    const beforeRefused = sent.length;
    expect((await sendGroupBind("MSG_BIND_DISALLOWED", "OPENID_BIND_1", code1)).status).toBe(200);
    const refusedMsg = sent.slice(beforeRefused).find((m) => m.body?.msg_type === 2);
    expect(refusedMsg?.body.markdown.content).toContain("Discord");
    expect(
      sqlite.query("SELECT COUNT(*) AS n FROM platform_binding_codes WHERE shop_id='shop' AND user_id='u_bind'").get(),
    ).toEqual({ n: 1 });

    // 2. Switch to 'all' mode requiring ['qqbot', 'discord'] -> first qqbot /bind succeeds and prompts remaining Discord.
    sqlite.run(
      "INSERT OR REPLACE INTO app_settings(shop_id,key,value_json,updated_at) VALUES ('shop','player.binding_policy',?,?)",
      [JSON.stringify({ providers: ["qqbot", "discord"], mode: "all" }), NOW],
    );
    clearShopDependenciesCache();

    const beforeStep1 = sent.length;
    expect((await sendGroupBind("MSG_BIND_ALL_1", "OPENID_BIND_1", code1)).status).toBe(200);
    const step1Msg = sent.slice(beforeStep1).find((m) => m.body?.msg_type === 2);
    expect(step1Msg?.body.markdown.content).toContain("已绑定 QQ 官方机器人");
    expect(step1Msg?.body.markdown.content).toContain("Discord");
    expect(step1Msg?.body.keyboard.content.rows[0].buttons.some((b: any) => b.label === "返回网页继续绑定" || b.render_data?.label === "返回网页继续绑定")).toBe(true);
  });

  it("applies custom per-scene buttons (append/replace/none) and custom Markdown templates on commands and broadcasts", async () => {
    // 1. Unit test applyQqSceneButtonConfig modes & variable substitution
    const defaultKb = buildQqQuickActionsKeyboard({
      quickActions: ["wallet"],
      isPrivate: false,
    });
    const customBtn = {
      id: "staff_bill",
      label: "查 {player} 账单",
      visitedLabel: "已查 {player}",
      style: "blue" as const,
      actionType: "callback" as const,
      data: "/billing {playerId}",
      permission: "admin_only" as const,
      row: 1,
    };
    const replaced = applyQqSceneButtonConfig(
      defaultKb,
      { mode: "replace", buttons: [customBtn] },
      { player: "小明", playerId: "p-123" },
    );
    expect(replaced && "content" in replaced ? replaced.content.rows.length : 0).toBe(1);
    const repBtn = replaced && "content" in replaced ? replaced.content.rows[0]!.buttons[0]! : null;
    expect(repBtn?.render_data.label).toBe("查 小明 账单");
    expect(repBtn?.render_data.visited_label).toBe("已查 小明");
    expect(repBtn?.render_data.style).toBe(1);
    expect(repBtn?.action.type).toBe(1);
    expect(repBtn?.action.data).toBe("cmd:/billing p-123");
    expect(repBtn?.action.permission.type).toBe(1);

    const appended = applyQqSceneButtonConfig(
      defaultKb,
      { mode: "append", buttons: [customBtn] },
      { player: "小明", playerId: "p-123" },
    );
    expect(appended && "content" in appended ? appended.content.rows.length : 0).toBe(2);

    const hidden = applyQqSceneButtonConfig(defaultKb, { mode: "none", buttons: [customBtn] }, {});
    expect(hidden).toBeUndefined();

    const unresolvedSkipped = applyQqSceneButtonConfig(defaultKb, { mode: "replace", buttons: [customBtn] }, {});
    expect(unresolvedSkipped).toBeUndefined();

    // 2. End-to-end QQ Official custom Markdown template + per-scene replyButtons + per-event announce buttons
    const { sqlite, env, app, call } = await fixture();
    const appId = "22334455";
    const secret = "test-secret-custom-md-buttons";
    const sent: Array<{ url: string; body: any }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      if (url === "https://api.bot.qq.com/app/getAppAccessToken") {
        return new Response(JSON.stringify({ access_token: "tok-custom", expires_in: "7200" }), { status: 200 });
      }
      if (url.includes("/v2/groups/") && url.endsWith("/info")) {
        return new Response(JSON.stringify({ code: 11253, message: "no perm" }), { status: 403 });
      }
      sent.push({ url, body });
      return new Response(JSON.stringify({ id: `sent-${sent.length}`, timestamp: NOW }), { status: 200 });
    }) as unknown as typeof fetch;

    sqlite.run("INSERT INTO players(shop_id,id,status,privacy_mode,created_at) VALUES ('shop','p-custom','active',0,?)", [NOW]);
    sqlite.run("INSERT INTO player_identities(shop_id,player_id,provider,subject,names_json,created_at) VALUES ('shop','p-custom','qqbot','CUSTOM_OPENID',?,?)", [JSON.stringify({ default: "测试玩家" }), NOW]);
    sqlite.run("INSERT INTO asset_holdings(shop_id,id,player_id,asset_type,asset_code,quantity) VALUES ('shop','h-c1','p-custom','currency','paid',8800)");

    const created = await call("POST", "/api/v1/merchant/bots", OWNER, {
      shopId: "shop",
      name: "Custom MD Bot",
      adapter: "qq_official",
      config: parseBotConfigV2({
        adapter: "qq_official",
        qqOfficial: {
          appId,
          sandbox: false,
          knownGroups: [{ groupOpenId: "GRP_CUSTOM", name: "自定义群", showAdminCommands: false }],
        },
        replyTemplates: {
          "wallet.success": "### 🧾 自定义钱包 · {shop}\n> 当前余额：**{balance} {currency}**",
        },
        replyButtons: {
          "wallet.success": {
            mode: "replace",
            buttons: [
              {
                id: "custom_bill",
                label: "看账单",
                style: "primary_solid",
                actionType: "callback",
                data: "/billing",
                permission: "everyone",
                row: 0,
              },
            ],
          },
        },
        announceGroups: [
          {
            id: "grp-custom",
            name: "自定义播报群",
            to: ["qqbot:GRP_CUSTOM"],
            events: {
              "session.started": { on: true, sources: ["page"] },
            },
            templates: {
              "announce.session.started.message": "### 🎮 自定义上机\n> {player} 使用了 **{plan}**",
            },
            buttons: {
              "session.started": {
                mode: "replace",
                buttons: [
                  {
                    id: "b_bill",
                    label: "查 {player} 账单",
                    style: "blue",
                    actionType: "callback",
                    data: "/billing {playerId}",
                    permission: "admin_only",
                    row: 0,
                  },
                ],
              },
            },
          },
        ],
      }),
      qqOfficialSecret: secret,
    });
    expect(created.status).toBe(201);
    const machine = created.body.bot;
    const webhookPath = `/integration/qq-bot/${machine.publicId}`;

    // Trigger /wallet command via webhook
    const payload = JSON.stringify({
      op: 0,
      id: "evt-custom-wallet",
      t: "GROUP_AT_MESSAGE_CREATE",
      d: {
        id: "MSG_CUSTOM_WALLET",
        group_openid: "GRP_CUSTOM",
        content: "/wallet",
        author: { id: "CUSTOM_OPENID", member_openid: "CUSTOM_OPENID" },
      },
    });
    const ts = freshTs();
    const sig = signTestWebhook(secret, ts, payload);
    const whRes = await app.fetch(
      new Request(`https://prism.test${webhookPath}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-bot-appid": appId,
          "x-signature-timestamp": ts,
          "x-signature-ed25519": sig,
        },
        body: payload,
      }),
      env,
    );
    expect(whRes.status).toBe(200);
    const walletMsg = sent.find((m) => m.body?.msg_type === 2);
    expect(walletMsg?.body.markdown.content).toBe("### 🧾 自定义钱包 · Arcade\n> 当前余额：**88 猫粮**");
    const walletBtns = walletMsg?.body.keyboard?.content?.rows?.[0]?.buttons ?? [];
    expect(walletBtns.length).toBe(1);
    expect(walletBtns[0]!.render_data.label).toBe("看账单");
    expect(walletBtns[0]!.render_data.style).toBe(4);
    expect(walletBtns[0]!.action.data).toBe("cmd:/billing");

    // Trigger session.started broadcast
    const beforeAnn = sent.length;
    await deliverQqOfficialAnnouncements(env, "shop", {
      key: "session.started",
      resourceId: "res-1",
      resourceName: "门口二维码",
      player: {
        playerId: "p-custom",
        displayName: "测试玩家",
        identities: [{ provider: "qqbot", subject: "CUSTOM_OPENID" }],
      },
      via: "page",
      values: { plan: "包夜套餐" },
    });
    const annMsg = sent.slice(beforeAnn).find((m) => m.url.includes("/GRP_CUSTOM/"));
    expect(annMsg?.body.markdown.content).toBe("### 🎮 自定义上机\n> **测试玩家** 使用了 **包夜套餐**");
    const annBtns = annMsg?.body.keyboard?.content?.rows?.[0]?.buttons ?? [];
    expect(annBtns.length).toBe(1);
    expect(annBtns[0]!.render_data.label).toBe("查 测试玩家 账单");
    expect(annBtns[0]!.action.data).toBe("cmd:/billing p-custom");
    expect(annBtns[0]!.action.permission.type).toBe(1);

    // 3. Standalone .item sub-template (items.item without items.success) resolves assetName,
    //    and multi-variant idle reminder preserves custom Markdown + custom buttons.
    sqlite.run(
      "INSERT INTO asset_definitions(shop_id,type,code,name,stackable,status) VALUES ('shop','coupon','free_ticket','免费入场券',1,'active')",
    );
    sqlite.run(
      "INSERT INTO asset_holdings(shop_id,id,player_id,asset_type,asset_code,quantity) VALUES ('shop','h-item-1','p-custom','coupon','free_ticket',2)",
    );
    const patched = await call("PATCH", `/api/v1/merchant/bots/${machine.id}`, OWNER, {
      config: parseBotConfigV2({
        adapter: "qq_official",
        qqOfficial: {
          appId,
          sandbox: false,
          knownGroups: [{ groupOpenId: "GRP_CUSTOM", name: "自定义群", showAdminCommands: false }],
        },
        replyTemplates: {
          "wallet.success": "### 🧾 自定义钱包 · {shop}\n> 当前余额：**{balance} {currency}**",
          "items.item": "• [{name}] ×{quantity}",
        },
        announceGroups: [
          {
            id: "grp-custom",
            name: "自定义播报群",
            to: ["qqbot:GRP_CUSTOM"],
            events: {
              "idle.reminder": { on: true, sources: ["system"] },
            },
            templates: {
              "announce.idle.reminder.device_idle": "### ⏱️ 闲置提醒\n> {devices} 将在 **{minutes} 分钟** 后关机",
            },
            buttons: {
              "idle.reminder": {
                mode: "replace",
                buttons: [
                  {
                    id: "keep_dev",
                    label: "延迟关机",
                    style: "primary_solid",
                    actionType: "callback",
                    data: "/keep {devices}",
                    permission: "everyone",
                    row: 0,
                  },
                ],
              },
            },
          },
        ],
      }),
    });
    expect(patched.status).toBe(200);

    const beforeItems = sent.length;
    const itemsPayload = JSON.stringify({
      op: 0,
      id: "evt-custom-items",
      t: "GROUP_AT_MESSAGE_CREATE",
      d: {
        id: "MSG_CUSTOM_ITEMS",
        group_openid: "GRP_CUSTOM",
        content: "/items",
        author: { id: "CUSTOM_OPENID", member_openid: "CUSTOM_OPENID" },
      },
    });
    const itemsRes = await app.fetch(
      new Request(`https://prism.test${webhookPath}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-bot-appid": appId,
          "x-signature-timestamp": ts,
          "x-signature-ed25519": signTestWebhook(secret, ts, itemsPayload),
        },
        body: itemsPayload,
      }),
      env,
    );
    expect(itemsRes.status).toBe(200);
    const itemsMsg = sent.slice(beforeItems).find((m) => m.body?.msg_type === 2);
    expect(itemsMsg?.body.markdown.content).toContain("• [免费入场券] ×2");
    expect(itemsMsg?.body.markdown.content).not.toContain("free_ticket");

    const beforeIdle = sent.length;
    await deliverQqOfficialIdleReminders(env, "shop", [
      {
        reason: "device_idle",
        at: Date.now() + 5 * 60_000,
        devices: [{ name: "舞萌" }],
      },
    ]);
    const idleMsg = sent.slice(beforeIdle).find((m) => m.url.includes("/GRP_CUSTOM/"));
    expect(idleMsg?.body.markdown.content).toBe("### ⏱️ 闲置提醒\n> 舞萌 将在 **5 分钟** 后关机");
    const idleBtns = idleMsg?.body.keyboard?.content?.rows?.[0]?.buttons ?? [];
    expect(idleBtns.length).toBe(1);
    expect(idleBtns[0]!.render_data.label).toBe("延迟关机");
    expect(idleBtns[0]!.action.data).toBe("cmd:/keep 舞萌");

    // 4. Custom billing.item & logout.success + logout.item preserve session plan label and paid/free deltas.
    sqlite.run(
      "INSERT INTO asset_definitions(shop_id,type,code,name,stackable,status) VALUES ('shop','currency','free','免费猫粮',1,'active')",
    );
    sqlite.run(
      "INSERT INTO asset_holdings(shop_id,id,player_id,asset_type,asset_code,quantity) VALUES ('shop','h-c2-free','p-custom','currency','free',50)",
    );
    sqlite.run(
      "INSERT INTO sessions(shop_id,id,player_id,started_at,status,payment_status,pricing_config_ids_json,label) VALUES ('shop','sess-custom-1','p-custom',?,'active','unpaid',?,'包夜区')",
      [new Date(Date.now() - 30 * 60_000).toISOString(), JSON.stringify(["base"])],
    );
    const patchedReceipt = await call("PATCH", `/api/v1/merchant/bots/${machine.id}`, OWNER, {
      config: {
        ...patched.body.bot.config,
        commands: {
          ...patched.body.bot.config.commands,
          defaultTemplates: {
            "wallet.success": "### 🧾 自定义钱包 · {shop}\n> 当前余额：**{balance} {currency}**",
            "items.item": "• [{name}] ×{quantity}",
            "billing.item": "• {plan} ({duration})：{amount} {currency}",
            "logout.success": "### ✅ 退场\n{items}\n实付：{paidDelta}｜赠送：{freeDelta}",
            "logout.item": "• {plan}：{amount} {currency}",
          },
        },
      },
    });
    expect(patchedReceipt.status).toBe(200);

    const beforeBilling = sent.length;
    const billingPayload = JSON.stringify({
      op: 0,
      id: "evt-custom-billing",
      t: "GROUP_AT_MESSAGE_CREATE",
      d: {
        id: "MSG_CUSTOM_BILLING",
        group_openid: "GRP_CUSTOM",
        content: "/billing",
        author: { id: "CUSTOM_OPENID", member_openid: "CUSTOM_OPENID" },
      },
    });
    const billingRes = await app.fetch(
      new Request(`https://prism.test${webhookPath}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-bot-appid": appId,
          "x-signature-timestamp": ts,
          "x-signature-ed25519": signTestWebhook(secret, ts, billingPayload),
        },
        body: billingPayload,
      }),
      env,
    );
    expect(billingRes.status).toBe(200);
    const billingMsg = sent.slice(beforeBilling).find((m) => m.body?.msg_type === 2);
    expect(billingMsg?.body.markdown.content).toContain("• 包夜区 (");
    expect(billingMsg?.body.markdown.content).toContain("1 猫粮");
    expect(billingMsg?.body.markdown.content).not.toContain("计时区间");

    const beforeLogout = sent.length;
    const logoutPayload = JSON.stringify({
      op: 0,
      id: "evt-custom-logout",
      t: "GROUP_AT_MESSAGE_CREATE",
      d: {
        id: "MSG_CUSTOM_LOGOUT",
        group_openid: "GRP_CUSTOM",
        content: "/logout",
        author: { id: "CUSTOM_OPENID", member_openid: "CUSTOM_OPENID" },
      },
    });
    const logoutRes = await app.fetch(
      new Request(`https://prism.test${webhookPath}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-bot-appid": appId,
          "x-signature-timestamp": ts,
          "x-signature-ed25519": signTestWebhook(secret, ts, logoutPayload),
        },
        body: logoutPayload,
      }),
      env,
    );
    expect(logoutRes.status).toBe(200);
    const logoutMsg = sent.slice(beforeLogout).find((m) => m.body?.msg_type === 2);
    expect(logoutMsg?.body.markdown.content).toContain("• 包夜区：1 猫粮");
    expect(logoutMsg?.body.markdown.content).toContain("实付：0.5｜赠送：0.5");
  });

  it("switches adapters losslessly, blocks disabled replyGroups, and serves GET/PUT /merchant/bot-chats", async () => {
    const { sqlite, env, app, call } = await fixture();
    const appId = "77889900";
    const clientSecret = "lossless-switch-secret";
    const sent: Array<{ url: string; body: any }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://api.bot.qq.com/app/getAppAccessToken") {
        return new Response(JSON.stringify({ access_token: "switch-tok", expires_in: "7200" }), { status: 200 });
      }
      if (url.includes("/v2/panels")) {
        return new Response(JSON.stringify({ records: [], is_end: true, panel_id: "p_sw" }), { status: 200 });
      }
      if (url.includes("/v2/groups/") && url.endsWith("/info")) {
        return new Response(JSON.stringify({ code: 11253, message: "no perm" }), { status: 403 });
      }
      sent.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
      return new Response(JSON.stringify({ id: `sw-${sent.length}`, timestamp: NOW }), { status: 200 });
    }) as unknown as typeof fetch;

    sqlite.run("INSERT INTO players(shop_id,id,status,privacy_mode,created_at) VALUES ('shop','p-sw','active',0,?)", [NOW]);
    sqlite.run("INSERT INTO player_identities(shop_id,player_id,provider,subject,names_json,created_at) VALUES ('shop','p-sw','qqbot','OPENID_SW',?,?)", [JSON.stringify({ default: "切换测试玩家" }), NOW]);

    // 1. Create a Koishi bot (issues integration token)
    const created = await call("POST", "/api/v1/merchant/bots", OWNER, {
      shopId: "shop",
      name: "可切换机器人",
      adapter: "koishi",
      config: parseBotConfigV2({
        adapter: "koishi",
        replyGroups: [
          { id: "rg-allow", name: "开放群", role: "player", to: ["qqbot:GRP_ALLOW"], templates: {} },
          { id: "rg-ban", name: "禁用群", role: "disabled", to: ["qqbot:GRP_BANNED"], templates: {} },
        ],
      }),
    });
    expect(created.status).toBe(201);
    const botToken = created.body.botToken as string;
    const machineId = created.body.bot.id as string;
    const webhookPath = `/integration/qq-bot/${created.body.bot.publicId}`;
    expect(created.body.bot.hasBotToken).toBe(true);
    expect(created.body.bot.adapter).toBe("koishi");

    // 2. Koishi route works; QQ webhook is rejected while adapter === "koishi"
    const koishiOk = await call("GET", "/api/v1/shops/shop-code/integration/bot", botToken);
    expect(koishiOk.status).toBe(200);

    const signAndSend = async (groupOpenId: string, msgId: string, content: string) => {
      const raw = JSON.stringify({
        op: 0,
        id: `evt-${msgId}`,
        t: "GROUP_AT_MESSAGE_CREATE",
        d: {
          id: msgId,
          group_openid: groupOpenId,
          content,
          author: { id: "OPENID_SW", member_openid: "OPENID_SW" },
        },
      });
      const ts = freshTs();
      return app.fetch(
        new Request(`https://prism.test${webhookPath}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-bot-appid": appId,
            "x-signature-timestamp": ts,
            "x-signature-ed25519": signTestWebhook(clientSecret, ts, raw),
          },
          body: raw,
        }),
        env,
      );
    };
    const qqWhileKoishi = await signAndSend("GRP_ALLOW", "MSG_WH_KOISHI", "/list");
    expect(qqWhileKoishi.status).toBe(404);

    // 3. Switch to QQ Official -> Koishi token is PRESERVED (hasBotToken: true), Koishi API returns 409 BOT_ADAPTER_INACTIVE
    const toQq = await call("PATCH", `/api/v1/merchant/bots/${machineId}`, OWNER, {
      adapter: "qq_official",
      config: {
        ...created.body.bot.config,
        connection: {
          adapter: "qq_official",
          qqOfficial: { appId, sandbox: false },
        },
      },
      qqOfficialSecret: clientSecret,
    });
    expect(toQq.status).toBe(200);
    expect(toQq.body.bot.adapter).toBe("qq_official");
    expect(toQq.body.bot.hasBotToken).toBe(true);
    expect(toQq.body.bot.hasQqOfficialSecret).toBe(true);

    const koishiBlocked = await call("GET", "/api/v1/shops/shop-code/integration/bot", botToken);
    expect(koishiBlocked.status).toBe(409);
    expect(koishiBlocked.body.error.code).toBe("BOT_ADAPTER_INACTIVE");

    // 4. Allowed group replies cleanly; disabled replyGroup silently drops incoming commands (still ACKs op=12)
    const beforeAllow = sent.length;
    expect((await signAndSend("GRP_ALLOW", "MSG_ALLOW_1", "/list")).status).toBe(200);
    expect(sent.slice(beforeAllow).length).toBe(1);
    expect(sent.slice(beforeAllow)[0]!.body.markdown.content).not.toContain("\n> ");
    expect(sent.slice(beforeAllow)[0]!.body.markdown.content).not.toContain("***");

    const beforeBan = sent.length;
    expect((await signAndSend("GRP_BANNED", "MSG_BAN_1", "/list")).status).toBe(200);
    expect(sent.slice(beforeBan).length).toBe(0);

    // 5. Switch BACK to Koishi without re-entering secret -> QQ secret is PRESERVED, Koishi works again with the SAME token!
    const toKoishi = await call("PATCH", `/api/v1/merchant/bots/${machineId}`, OWNER, {
      adapter: "koishi",
    });
    expect(toKoishi.status).toBe(200);
    expect(toKoishi.body.bot.adapter).toBe("koishi");
    expect(toKoishi.body.bot.hasBotToken).toBe(true);
    expect(toKoishi.body.bot.hasQqOfficialSecret).toBe(true);
    expect(toKoishi.body.bot.config.connection.qqOfficial?.appId).toBe(appId);

    const koishiRestored = await call("GET", "/api/v1/shops/shop-code/integration/bot", botToken);
    expect(koishiRestored.status).toBe(200);
    expect((await signAndSend("GRP_ALLOW", "MSG_WH_RESTORED", "/list")).status).toBe(404);

    // 6. PUT & GET /api/v1/merchant/bot-chats updates shared shop directory and never leaks private:* as group observations
    const putChats = await call("PUT", "/api/v1/merchant/bot-chats?shopId=shop", OWNER, {
      chats: [
        { channel: "onebot:999888", name: "总玩家群" },
        { channel: "qqbot:GRP_ALLOW", name: "官方允许群" },
      ],
    });
    expect(putChats.status).toBe(200);
    expect(putChats.body.chats.find((c: { channel: string; remark?: string }) => c.channel === "onebot:999888")?.remark).toBe("总玩家群");
    expect(putChats.body.chats.find((c: { channel: string; remark?: string }) => c.channel === "qqbot:GRP_ALLOW")?.remark).toBe("官方允许群");
  });

  it("renders crisp default Markdown cards across commands with zero blockquotes, dividers, filler, or self playerIds", async () => {
    const { sqlite, env, app, call } = await fixture();
    const appId = "88990011";
    const clientSecret = "clean-cards-secret";
    const sent: Array<{ url: string; body: any }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://api.bot.qq.com/app/getAppAccessToken") {
        return new Response(JSON.stringify({ access_token: "cards-tok", expires_in: "7200" }), { status: 200 });
      }
      if (url.includes("/v2/groups/") && url.endsWith("/info")) {
        return new Response(JSON.stringify({ code: 11253, message: "no perm" }), { status: 403 });
      }
      sent.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
      return new Response(JSON.stringify({ id: `card-${sent.length}`, timestamp: NOW }), { status: 200 });
    }) as unknown as typeof fetch;

    sqlite.run("INSERT INTO players(shop_id,id,status,privacy_mode,created_at) VALUES ('shop','p-clean','active',0,?)", [NOW]);
    sqlite.run("INSERT INTO player_identities(shop_id,player_id,provider,subject,names_json,created_at) VALUES ('shop','p-clean','qqbot','OPENID_CLEAN',?,?)", [JSON.stringify({ default: "清爽玩家" }), NOW]);
    sqlite.run("INSERT INTO asset_holdings(shop_id,id,player_id,asset_type,asset_code,quantity) VALUES ('shop','h-clean','p-clean','currency','paid',3000)");
    sqlite.run("INSERT INTO sessions(shop_id,id,player_id,started_at,status,payment_status,pricing_config_ids_json) VALUES ('shop','sess-clean','p-clean',?,'active','unpaid',?)", [
      new Date(Date.now() - 15 * 60_000).toISOString(),
      JSON.stringify(["base"]),
    ]);

    const botAll = await call("POST", "/api/v1/merchant/bots", OWNER, {
      shopId: "shop",
      name: "Cards Bot All",
      adapter: "qq_official",
      config: parseBotConfigV2({ adapter: "qq_official", qqOfficial: { appId, sandbox: false } }),
      qqOfficialSecret: clientSecret,
    });
    expect(botAll.status).toBe(201);
    const webhookPath = `/integration/qq-bot/${botAll.body.bot.publicId}`;
    const sendCmd = async (msgId: string, content: string) => {
      const raw = JSON.stringify({
        op: 0,
        id: `evt-${msgId}`,
        t: "GROUP_AT_MESSAGE_CREATE",
        d: { id: msgId, group_openid: "GRP_CLEAN", content, author: { id: "OPENID_CLEAN", member_openid: "OPENID_CLEAN" } },
      });
      const ts = freshTs();
      const res = await app.fetch(
        new Request(`https://prism.test${webhookPath}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-bot-appid": appId,
            "x-signature-timestamp": ts,
            "x-signature-ed25519": signTestWebhook(clientSecret, ts, raw),
          },
          body: raw,
        }),
        env,
      );
      expect(res.status).toBe(200);
      return sent.at(-1);
    };

    for (const [id, cmd] of [
      ["MSG_C_WALLET", "/wallet"],
      ["MSG_C_BILLING", "/billing"],
      ["MSG_C_LIST", "/list"],
      ["MSG_C_SHOW", "/show"],
      ["MSG_C_TABLES", "/table.list"],
    ] as const) {
      const reply = await sendCmd(id, cmd);
      const md: string = reply?.body?.markdown?.content ?? "";
      expect(md).toContain("### ");
      expect(md).not.toContain("\n> ");
      expect(md.startsWith("> ")).toBe(false);
      expect(md).not.toContain("***");
      expect(md).not.toContain("· Arcade");
      expect(md).not.toContain("p-clean");
      if (cmd === "/table.list") {
        expect(reply?.body?.keyboard).toBeUndefined();
      }
    }

    // Readonly bot `/login` returns single web link button and zero > / *** / playerId.
    const switchedReadonly = await call("PATCH", `/api/v1/merchant/bots/${botAll.body.bot.id}`, OWNER, {
      config: {
        ...botAll.body.bot.config,
        access: { ...botAll.body.bot.config.access, defaultCommandPreset: "readonly" },
      },
    });
    expect(switchedReadonly.status).toBe(200);
    const readonlyReply = await sendCmd("MSG_C_READONLY", "/login");
    const roMd: string = readonlyReply?.body?.markdown?.content ?? "";
    expect(roMd).toContain("### ");
    expect(roMd).not.toContain("\n> ");
    expect(roMd).not.toContain("***");
    expect(roMd).not.toContain("p-clean");
    const roButtons = (readonlyReply?.body?.keyboard?.content?.rows ?? []).flatMap((r: any) => r.buttons);
    expect(roButtons).toHaveLength(1);
    expect(roButtons[0]?.action?.type).toBe(0);
    expect(roButtons[0]?.action?.data).toBe("https://prism.test/t/shop-code");
  });

  it("enforces unified chatRules: clears legacy groups, overrides commandMode/disabledCommands, syncs per-chat QQ panels, unifies ignorePrivacyMode, and delivers to disabled-role broadcast chats", async () => {
    const { sqlite, env, app, call } = await fixture();
    const appId = "77665544";
    const secret = "chat-rules-secret";
    const sentMsgs: Array<{ url: string; body: any }> = [];
    const panelCalls: Array<{ method: string; url: string; body: any }> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      if (url === "https://api.bot.qq.com/app/getAppAccessToken") {
        return new Response(JSON.stringify({ access_token: "rules-tok", expires_in: "7200" }), { status: 200 });
      }
      if (url.includes("/v2/groups/") && url.endsWith("/info")) {
        return new Response(JSON.stringify({ code: 11253, message: "no perm" }), { status: 403 });
      }
      if (url.includes("/v2/panels")) {
        panelCalls.push({ method, url, body });
        if (method === "GET") {
          return new Response(JSON.stringify({ records: [], is_end: true }), { status: 200 });
        }
        if (method === "POST" && url.endsWith("/v2/panels")) {
          return new Response(JSON.stringify({ panel_id: `panel_${panelCalls.length}` }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      }
      sentMsgs.push({ url, body });
      return new Response(JSON.stringify({ id: `m-${sentMsgs.length}`, timestamp: NOW }), { status: 200 });
    }) as unknown as typeof fetch;

    // Enable shop-wide privacy mode
    sqlite.run(
      "INSERT INTO app_settings(shop_id,key,value_json,updated_at) VALUES ('shop','player.privacy',?,?)",
      [JSON.stringify({ enabled: true }), NOW],
    );
    // Privacy-enabled active player + open active player (so OPENID_OPEN can query /list)
    sqlite.run("INSERT INTO players(shop_id,id,status,privacy_mode,created_at) VALUES ('shop','p-priv','active',1,?)", [NOW]);
    sqlite.run(
      "INSERT INTO player_identities(shop_id,player_id,provider,subject,names_json,created_at) VALUES ('shop','p-priv','qqbot','OPENID_PRIV',?,?)",
      [JSON.stringify({ default: "隐私真名" }), NOW],
    );
    sqlite.run("INSERT INTO sessions(shop_id,id,player_id,started_at,status,payment_status,pricing_config_ids_json) VALUES ('shop','s-priv','p-priv',?,'active','unpaid',?)", [
      NOW,
      JSON.stringify(["base"]),
    ]);

    sqlite.run("INSERT INTO players(shop_id,id,status,privacy_mode,created_at) VALUES ('shop','p-open','active',0,?)", [NOW]);
    sqlite.run(
      "INSERT INTO player_identities(shop_id,player_id,provider,subject,names_json,created_at) VALUES ('shop','p-open','qqbot','OPENID_OPEN',?,?)",
      [JSON.stringify({ default: "普通玩家" }), NOW],
    );
    sqlite.run("INSERT INTO asset_holdings(shop_id,id,player_id,asset_type,asset_code,quantity) VALUES ('shop','h-open','p-open','currency','paid',5000)");

    // Create Bot first with legacy replyGroups + announceGroups
    const created = await call("POST", "/api/v1/merchant/bots", OWNER, {
      shopId: "shop",
      name: "ChatRules Bot",
      adapter: "qq_official",
      config: parseBotConfigV2({
        adapter: "qq_official",
        playerCommands: "all",
        replyGroups: [{ id: "old-rg", name: "旧回复组", role: "player", to: ["qqbot:G_OLD"], templates: {} }],
        announceGroups: [
          {
            id: "old-ag",
            name: "旧播报组",
            to: ["qqbot:G_OLD"],
            events: { "power.changed.on": { on: true, sources: [] } },
            templates: {},
          },
        ],
        qqOfficial: { appId, sandbox: false },
      }),
      qqOfficialSecret: secret,
    });
    expect(created.status).toBe(201);
    const botId = created.body.bot.id as string;
    const webhookPath = `/integration/qq-bot/${created.body.bot.publicId}`;

    // PATCH with canonical chatRules -> clears legacy bindings & profiles
    const patched = await call("PATCH", `/api/v1/merchant/bots/${botId}`, OWNER, {
      adapter: "qq_official",
      config: parseBotConfigV2({
        adapter: "qq_official",
        playerCommands: "all",
        chatRules: [
          {
            channel: "qqbot:G_READONLY",
            role: "player",
            commandMode: "readonly",
            disabledCommands: ["billing"],
            ignorePrivacyMode: false,
          },
          {
            channel: "qqbot:G_PRIV_ADMIN",
            role: "admin",
            commandMode: "all",
            ignorePrivacyMode: true,
            announcements: {
              events: { "session.started": { on: true, sources: ["page"] } },
              templates: { "announce.session.started.message": "管理:{player}" },
            },
          },
          {
            channel: "qqbot:G_BCAST_ONLY",
            role: "disabled",
            ignorePrivacyMode: false,
            announcements: {
              events: { "session.started": { on: true, sources: ["page"] } },
              templates: { "announce.session.started.message": "通知:{player}" },
            },
          },
        ],
        qqOfficial: { appId, sandbox: false },
      }),
    });
    expect(patched.status).toBe(200);
    expect(Object.keys(patched.body.bot.config.access.chats).sort()).toEqual([
      "qqbot:G_BCAST_ONLY",
      "qqbot:G_PRIV_ADMIN",
      "qqbot:G_READONLY",
    ]);
    expect(patched.body.bot.config.broadcasts.profiles).toHaveLength(2);

    // bot-chats directory discovers all concrete chatRules channels
    const chatDir = await call("GET", "/api/v1/merchant/bot-chats?shopId=shop", OWNER);
    expect(chatDir.status).toBe(200);
    const listedChannels = new Set((chatDir.body.chats as Array<{ channel: string }>).map((c) => c.channel));
    expect(listedChannels.has("qqbot:G_READONLY")).toBe(true);
    expect(listedChannels.has("qqbot:G_PRIV_ADMIN")).toBe(true);
    expect(listedChannels.has("qqbot:G_BCAST_ONLY")).toBe(true);

    const sendGroupCmd = async (groupOpenId: string, msgId: string, content: string, subject = "OPENID_OPEN") => {
      const before = sentMsgs.length;
      const raw = JSON.stringify({
        op: 0,
        id: `evt-${msgId}`,
        t: "GROUP_AT_MESSAGE_CREATE",
        d: { id: msgId, group_openid: groupOpenId, content, author: { id: subject, member_openid: subject } },
      });
      const ts = freshTs();
      const res = await app.fetch(
        new Request(`https://prism.test${webhookPath}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-bot-appid": appId,
            "x-signature-timestamp": ts,
            "x-signature-ed25519": signTestWebhook(secret, ts, raw),
          },
          body: raw,
        }),
        env,
      );
      expect(res.status).toBe(200);
      return sentMsgs.slice(before);
    };

    // 1. G_READONLY overrides global "all" -> blocks /login with readonly notice, while /wallet still works
    const roLogin = await sendGroupCmd("G_READONLY", "M_RO_LOGIN", "/login");
    expect(roLogin[0]?.body?.markdown?.content).toContain("仅支持查询");
    const roWallet = await sendGroupCmd("G_READONLY", "M_RO_WALLET", "/wallet");
    expect(roWallet[0]?.body?.markdown?.content).toContain("50");

    // 2. G_READONLY disables billing -> BOT_COMMAND_DISABLED_IN_CHAT notice instead of ledger
    const roBilling = await sendGroupCmd("G_READONLY", "M_RO_BILL", "/billing");
    expect(roBilling[0]?.body?.markdown?.content).toContain("未开放");

    // 3. /list in G_READONLY masks p-priv, while /list in G_PRIV_ADMIN reveals real name (unified ignorePrivacyMode)
    const roList = await sendGroupCmd("G_READONLY", "M_RO_LIST", "/list");
    expect(roList[0]?.body?.markdown?.content).toContain("匿名玩家");
    expect(roList[0]?.body?.markdown?.content).not.toContain("隐私真名");

    const adminList = await sendGroupCmd("G_PRIV_ADMIN", "M_ADM_LIST", "/list");
    expect(adminList[0]?.body?.markdown?.content).toContain("隐私真名");
    expect(adminList[0]?.body?.markdown?.content).toContain("p-priv");

    // 4. G_BCAST_ONLY has role: "disabled" -> silently ignores commands
    const mutedReply = await sendGroupCmd("G_BCAST_ONLY", "M_MUTED_WALLET", "/wallet");
    expect(mutedReply).toHaveLength(0);

    // 5. Proactive announcement delivers to both G_PRIV_ADMIN (unmasked) and G_BCAST_ONLY (masked, despite disabled command role)
    const beforeAnn = sentMsgs.length;
    await deliverQqOfficialAnnouncements(env, "shop", {
      key: "session.started",
      resourceId: "res-1",
      resourceName: "机台 A",
      player: {
        playerId: "p-priv",
        displayName: "隐私真名",
        identities: [{ provider: "qqbot", subject: "OPENID_PRIV" }],
      },
      via: "page",
      values: { plan: "自由计时" },
    });
    const annSent = sentMsgs.slice(beforeAnn);
    const adminAnn = annSent.find((m) => m.url.includes("/G_PRIV_ADMIN/"));
    const bcastOnlyAnn = annSent.find((m) => m.url.includes("/G_BCAST_ONLY/"));
    expect(adminAnn?.body?.markdown?.content).toContain("管理:");
    expect(adminAnn?.body?.markdown?.content).toContain("隐私真名");
    expect(adminAnn?.body?.markdown?.content).toContain("p-priv");
    expect(adminAnn?.body?.markdown?.content).not.toContain("匿名玩家");
    expect(bcastOnlyAnn?.body?.markdown?.content).toContain("通知:");
    expect(bcastOnlyAnn?.body?.markdown?.content).toContain("匿名玩家");
    expect(bcastOnlyAnn?.body?.markdown?.content).not.toContain("隐私真名");

    // 6. QQ /v2/panels sync routes G_BCAST_ONLY -> group_disabled, G_PRIV_ADMIN -> group_admin, and G_READONLY omits billing & login
    panelCalls.length = 0;
    const synced = await call("POST", `/api/v1/merchant/bots/${botId}/qq-bot/sync-commands`, OWNER, {});
    expect(synced.status).toBe(200);
    const createdPanels = panelCalls.filter((c) => c.method === "POST" && c.url.endsWith("/v2/panels"));
    const disabledPanel = createdPanels.find(
      (c) => c.body?.scope === "group" && c.body?.group_openids?.includes("G_BCAST_ONLY"),
    );
    expect(disabledPanel?.body?.panel?.remark).toBe(PRISM_QQ_PANEL_REMARKS.group_disabled);
    expect(disabledPanel?.body?.panel?.items?.some((i: any) => i.type === "cmd")).toBe(false);
    expect(disabledPanel?.body?.panel?.items?.[0]?.type).toBe("link");

    const readonlyPanel = createdPanels.find(
      (c) => c.body?.scope === "group" && c.body?.group_openids?.includes("G_READONLY"),
    );
    const roPanelCmds = (readonlyPanel?.body?.panel?.items ?? []).map((i: any) => i.name);
    expect(roPanelCmds).toContain("/wallet");
    expect(roPanelCmds).not.toContain("/billing");
    expect(roPanelCmds).not.toContain("/login");
  });

  it("enforces timestamp freshness window, token 401 refresh retry, smart fallback without extra seq, proactive images, C2C reject persistence, panel auto-sync triggers, dedup cleanup, and connectivity test", async () => {
    // A. Timestamp freshness window unit checks
    const nowMs = 1_750_000_000_000;
    const nowSec = Math.floor(nowMs / 1000);
    expect(isQqWebhookTimestampFresh(String(nowSec), nowMs, 300)).toBe(true);
    expect(isQqWebhookTimestampFresh(String(nowSec - 300), nowMs, 300)).toBe(true);
    expect(isQqWebhookTimestampFresh(String(nowSec + 300), nowMs, 300)).toBe(true);
    expect(isQqWebhookTimestampFresh(String(nowSec - 301), nowMs, 300)).toBe(false);
    expect(isQqWebhookTimestampFresh(String(nowSec + 301), nowMs, 300)).toBe(false);
    expect(isQqWebhookTimestampFresh("not-a-timestamp", nowMs, 300)).toBe(false);

    const vecSecret = "naOC0ocQE3shWLAfffVLB1rhYPG7";
    const staleTs = String(nowSec - 301);
    const sampleBody = '{"op":0,"t":"GROUP_AT_MESSAGE_CREATE","d":{}}';
    const staleSig = signTestWebhook(vecSecret, staleTs, sampleBody);
    expect(verifyQqWebhookSignature(vecSecret, staleTs, sampleBody, staleSig, { nowMs, maxSkewSeconds: 300 })).toBe(false);

    // B. Access token 401 refresh retry for both postMessage and requestJson
    clearQqTokenCache();
    let tokenIssueCount = 0;
    let apiAttempt = 0;
    const retryCalls: Array<{ path: string; auth: string | null }> = [];
    const retryClient = new QqBotOpenApiClient({
      appId: "retry-app-1",
      clientSecret: "retry-secret-1",
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.toString() === "https://api.bot.qq.com/app/getAppAccessToken") {
          tokenIssueCount += 1;
          return new Response(JSON.stringify({ access_token: `tok-r-${tokenIssueCount}`, expires_in: 7200 }), { status: 200 });
        }
        apiAttempt += 1;
        retryCalls.push({ path: url.pathname, auth: new Headers(init?.headers).get("authorization") });
        if (apiAttempt === 1 || apiAttempt === 3) {
          return new Response(JSON.stringify({ code: 11244, message: "token expired" }), { status: 401 });
        }
        return new Response(JSON.stringify({ id: "ok-after-refresh", panel_id: "p1", scope: "group", target_type: "all", panel: { items: [] } }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    const postRes = await retryClient.sendGroupMessage("GRP_RETRY", { content: "hi" });
    expect(postRes.id).toBe("ok-after-refresh");
    const panelRes = await retryClient.getCommandPanel("p1");
    expect(panelRes.panel_id).toBe("p1");
    expect(tokenIssueCount).toBe(3);
    expect(retryCalls).toEqual([
      { path: "/v2/groups/GRP_RETRY/messages", auth: "QQBot tok-r-1" },
      { path: "/v2/groups/GRP_RETRY/messages", auth: "QQBot tok-r-2" },
      { path: "/v2/panels/p1", auth: "QQBot tok-r-2" },
      { path: "/v2/panels/p1", auth: "QQBot tok-r-3" },
    ]);

    // C. Smart fallback: skips redundant unstripped Markdown, strips plain-text URLs, and respects msg_seq <= 5
    expect(stripQqPlainTextUrls("请前往网页充值：https://prism.test/t/s1")).toBe("请前往网页充值");
    const fallbackCalls: Array<{ msgType: number; msgSeq?: number; markdown?: string; content?: string; hasKeyboard: boolean }> = [];
    const seqCapClient = new QqBotOpenApiClient({
      appId: "fb-seq-app",
      clientSecret: "fb-seq-secret",
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "https://api.bot.qq.com/app/getAppAccessToken") {
          return new Response(JSON.stringify({ access_token: "fb-seq-tok", expires_in: 7200 }), { status: 200 });
        }
        const body = JSON.parse(String(init?.body));
        fallbackCalls.push({
          msgType: body.msg_type,
          msgSeq: body.msg_seq,
          markdown: body.markdown?.content,
          content: body.content,
          hasKeyboard: Boolean(body.keyboard),
        });
        if (body.msg_type === 2) {
          return new Response(JSON.stringify({ code: 40034011, message: "markdown rejected" }), { status: 400 });
        }
        if (body.msg_type === 0 && typeof body.content === "string" && body.content.includes("https://")) {
          return new Response(JSON.stringify({ code: 304082, message: "url not allowed" }), { status: 400 });
        }
        return new Response(JSON.stringify({ id: "plain-ok" }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    let c2cSeq = 2;
    const seqCapRes = await seqCapClient.sendRichPrivateMessage("USR_SEQ", {
      text: "请前往网页：https://prism.test/t/shop",
      markdown: "### 提示\n[打开店铺网页](https://prism.test/t/shop)",
      keyboard: {
        content: {
          rows: [{
            buttons: [
              { id: "b1", render_data: { label: "打开", visited_label: "打开", style: 1 }, action: { type: 0, permission: { type: 2 }, data: "https://prism.test/t/shop" } },
              { id: "b2", render_data: { label: "查账", visited_label: "查账", style: 0 }, action: { type: 1, permission: { type: 2 }, data: "cmd:/billing" } },
            ],
          }],
        },
      },
      msgId: "MSG_SEQ_CAP",
      nextSeq: () => c2cSeq++,
    });
    expect(seqCapRes.id).toBe("plain-ok");
    expect(fallbackCalls.map((c) => c.msgSeq)).toEqual([2, 3, 4, 5]);
    expect(fallbackCalls[2]!.markdown).not.toContain("https://");
    expect(fallbackCalls[3]!).toMatchObject({ msgType: 0, msgSeq: 5, content: "请前往网页" });

    // D. Full HTTP integration checks on freshly created bot
    const { sqlite, env, app, call } = await fixture();
    const appId = "88990011";
    const clientSecret = "edge-gap-secret-key-01";
    const calls: Array<{ method: string; url: string; body: any }> = [];
    let getAccessTokenFail = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      if (url === "https://api.bot.qq.com/app/getAppAccessToken") {
        if (getAccessTokenFail) {
          return new Response(JSON.stringify({ code: 100007, message: "invalid secret" }), { status: 400 });
        }
        return new Response(JSON.stringify({ access_token: "edge-tok", expires_in: 7200 }), { status: 200 });
      }
      calls.push({ method, url, body });
      if (method === "GET" && url.includes("/v2/groups/GRP_NEW_INTER/info")) {
        return new Response(JSON.stringify({ group_openid: "GRP_NEW_INTER", group_name: "按钮新群" }), { status: 200 });
      }
      if (method === "GET" && url.includes("/v2/groups/") && url.endsWith("/info")) {
        return new Response(JSON.stringify({ code: 11253, message: "no perm" }), { status: 403 });
      }
      if (url.includes("/v2/panels")) {
        if (method === "GET") return new Response(JSON.stringify({ records: [], is_end: true }), { status: 200 });
        if (method === "POST" && url.endsWith("/v2/panels")) return new Response(JSON.stringify({ panel_id: `p_${calls.length}` }), { status: 200 });
        return new Response(JSON.stringify({}), { status: 200 });
      }
      if (url.endsWith("/files")) {
        return new Response(JSON.stringify({ file_info: `FILE_${calls.length}`, ttl: 3600 }), { status: 200 });
      }
      return new Response(JSON.stringify({ id: `m_${calls.length}`, timestamp: NOW }), { status: 200 });
    }) as unknown as typeof fetch;

    const created = await call("POST", "/api/v1/merchant/bots", OWNER, {
      shopId: "shop",
      name: "Edge Gap Bot",
      adapter: "qq_official",
      config: parseBotConfigV2({
        adapter: "qq_official",
        qqOfficial: { appId, sandbox: false },
        chatRules: [
          {
            channel: "qqbot:GRP_PROOF",
            role: "player",
            announcements: { events: { "gift.purchased": { on: true, sources: [] } } },
          },
          {
            channel: "qqbot:private:USER_C2C_OK",
            role: "player",
            announcements: {
              events: {
                "gift.purchased": { on: true, sources: [] },
                "idle.reminder": { on: true, sources: ["system"] },
                "platform.maintenance": { on: true, sources: ["system"] },
              },
              buttons: {
                "idle.reminder": {
                  mode: "replace",
                  buttons: [{ id: "idle_btn", label: "{shop}", actionType: "callback", data: "/show" }],
                },
                "platform.maintenance": {
                  mode: "replace",
                  buttons: [{ id: "maint_btn", label: "{shop}", actionType: "callback", data: "/show" }],
                },
              },
            },
          },
          {
            channel: "qqbot:private:USER_C2C_MUTED",
            role: "disabled",
          },
        ],
      }),
      qqOfficialSecret: clientSecret,
    });
    expect(created.status).toBe(201);
    const botId = created.body.bot.id as string;
    const webhookPath = `/integration/qq-bot/${created.body.bot.publicId}`;

    // D1. Connectivity test route succeeds & handles invalid credentials (502 QQ_BOT_API_ERROR)
    const testOk = await call("POST", `/api/v1/merchant/bots/${botId}/qq-bot/test`, OWNER, {});
    expect(testOk.status).toBe(200);
    expect(testOk.body).toMatchObject({ ok: true, appId, sandbox: false });
    expect(typeof testOk.body.latencyMs).toBe("number");

    getAccessTokenFail = true;
    const testFail = await call("POST", `/api/v1/merchant/bots/${botId}/qq-bot/test`, OWNER, {});
    expect(testFail.status).toBe(502);
    expect(testFail.body.error.code).toBe("QQ_BOT_API_ERROR");
    getAccessTokenFail = false;

    const postWebhook = async (payload: Record<string, unknown>, tsOverride?: string, waitUntil?: (p: Promise<unknown>) => void) => {
      const raw = JSON.stringify(payload);
      const ts = tsOverride ?? freshTs();
      const req = new Request(`https://prism.test${webhookPath}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-bot-appid": appId,
          "x-signature-timestamp": ts,
          "x-signature-ed25519": signTestWebhook(clientSecret, ts, raw),
        },
        body: raw,
      });
      return waitUntil
        ? app.fetch(req, env, { waitUntil, passThroughOnException: () => {} } as unknown as ExecutionContext)
        : app.fetch(req, env);
    };

    // D2. Validly signed webhook older than 5m is rejected with HTTP 401
    const expiredRes = await postWebhook(
      { op: 0, id: "evt-stale-1", t: "GROUP_AT_MESSAGE_CREATE", d: { id: "M_STALE", group_openid: "GRP_PROOF", content: "/show", author: { id: "U1", member_openid: "U1" } } },
      String(Math.floor(Date.now() / 1000) - 301),
    );
    expect(expiredRes.status).toBe(401);

    // D3. Proactive announcement with proof image uploads & sends msg_type=7 to both group & C2C
    const proofBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const beforeImg = calls.length;
    await deliverQqOfficialAnnouncements(env, "shop", {
      key: "gift.purchased",
      resourceId: "order-1",
      resourceName: "充值礼",
      player: null,
      via: "page",
      values: {
        bill: [
          { text: "充值购买（已发放）\n项目：100币" },
          { image: `data:image/png;base64,${proofBase64}` },
        ],
      },
    });
    const imgCalls = calls.slice(beforeImg);
    expect(imgCalls.some((c) => c.url.endsWith("/v2/groups/GRP_PROOF/files") && c.body?.file_type === 1 && c.body?.file_data === proofBase64)).toBe(true);
    expect(imgCalls.some((c) => c.url.endsWith("/v2/groups/GRP_PROOF/messages") && c.body?.msg_type === 7 && c.body?.media?.file_info)).toBe(true);
    expect(imgCalls.some((c) => c.url.endsWith("/v2/users/USER_C2C_OK/files") && c.body?.file_type === 1)).toBe(true);
    expect(imgCalls.some((c) => c.url.endsWith("/v2/users/USER_C2C_OK/messages") && c.body?.msg_type === 7)).toBe(true);

    // D4. idle.reminder & platform.maintenance resolve tenant shop name ("Arcade") instead of bot name
    const beforeSysCtx = calls.length;
    await deliverQqOfficialIdleReminders(env, "shop", [{ reason: "device_idle", at: Date.now() + 5 * 60_000, devices: [{ name: "舞萌" }] }]);
    await deliverQqOfficialMaintenance(env, "shop", { stage: "ahead", minutes: 5, expectedMinutes: 10 });
    const sysCtxMsgs = calls.slice(beforeSysCtx).filter((c) => c.url.includes("/v2/users/USER_C2C_OK/messages"));
    expect(sysCtxMsgs).toHaveLength(2);
    for (const msg of sysCtxMsgs) {
      const btnLabels = (msg.body?.keyboard?.content?.rows ?? []).flatMap((r: any) => r.buttons).map((b: any) => b.render_data.label);
      expect(btnLabels).toContain("Arcade");
    }

    // D5. C2C_MSG_REJECT persists state and suppresses proactive delivery; C2C_MSG_RECEIVE re-enables it
    await postWebhook({ op: 0, id: "evt-c2c-rej", t: "C2C_MSG_REJECT", d: { user_openid: "USER_C2C_OK" } });
    expect(await readQqBotC2cState(env.DB, "shop", botId)).toEqual([
      expect.objectContaining({ userOpenId: "USER_C2C_OK", rejectProactive: true }),
    ]);
    const beforeRejDeliver = calls.length;
    await deliverQqOfficialMaintenance(env, "shop", { stage: "done" });
    expect(calls.slice(beforeRejDeliver).some((c) => c.url.includes("USER_C2C_OK"))).toBe(false);

    await postWebhook({ op: 0, id: "evt-c2c-recv", t: "C2C_MSG_RECEIVE", d: { openid: "USER_C2C_OK" } });
    expect(await readQqBotC2cState(env.DB, "shop", botId)).toEqual([]);
    const beforeRecvDeliver = calls.length;
    await deliverQqOfficialMaintenance(env, "shop", { stage: "done" });
    expect(calls.slice(beforeRecvDeliver).some((c) => c.url.includes("USER_C2C_OK"))).toBe(true);

    // D6. FRIEND_DEL also blocks proactive C2C delivery
    await postWebhook({ op: 0, id: "evt-c2c-fdel", t: "FRIEND_DEL", d: { user_openid: "USER_C2C_OK" } });
    const beforeFdelDeliver = calls.length;
    await deliverQqOfficialMaintenance(env, "shop", { stage: "done" });
    expect(calls.slice(beforeFdelDeliver).some((c) => c.url.includes("USER_C2C_OK"))).toBe(false);

    // D7. Disabled C2C chat silently drops both non-query command (no input_notify, no refusal) and non-command chat
    const beforeMutedC2c = calls.length;
    await postWebhook({
      op: 0,
      id: "evt-c2c-muted-cmd",
      t: "C2C_MESSAGE_CREATE",
      d: { id: "M_MUTED_CMD", content: "/bind 123456", author: { id: "USER_C2C_MUTED", user_openid: "USER_C2C_MUTED" } },
    });
    await postWebhook({
      op: 0,
      id: "evt-c2c-muted-chat",
      t: "C2C_MESSAGE_CREATE",
      d: { id: "M_MUTED_CHAT", content: "老板在吗", author: { id: "USER_C2C_MUTED", user_openid: "USER_C2C_MUTED" } },
    });
    expect(calls.slice(beforeMutedC2c)).toHaveLength(0);

    // D8. INTERACTION_CREATE in unseen group records the group (including getGroupInfo)
    const beforeInter = calls.length;
    await postWebhook({
      op: 0,
      id: "evt-inter-newgrp",
      t: "INTERACTION_CREATE",
      d: {
        id: "INTER_NEW_GRP",
        chat_type: 1,
        group_openid: "GRP_NEW_INTER",
        group_member_openid: "OPENID_INTER_1",
        data: { resolved: { button_data: "cmd:/list" } },
      },
    });
    const interCalls = calls.slice(beforeInter);
    expect(interCalls.some((c) => c.method === "GET" && c.url.includes("/v2/groups/GRP_NEW_INTER/info"))).toBe(true);
    const interChats = await call("GET", "/api/v1/merchant/bot-chats?shopId=shop", OWNER);
    expect((interChats.body.chats as Array<{ channel: string; fetchedName?: string }>).find((c) => c.channel === "qqbot:GRP_NEW_INTER")?.fetchedName).toBe("按钮新群");

    // D9. GROUP_ADD_ROBOT & GROUP_DEL_ROBOT trigger group panel sync automatically
    const beforeJoinPanel = calls.length;
    await postWebhook({ op: 0, id: "GROUP_ADD_ROBOT:evt-join-panel", t: "GROUP_ADD_ROBOT", d: { group_openid: "GRP_JOIN_SYNC" } });
    expect(calls.slice(beforeJoinPanel).some((c) => c.url.includes("/v2/panels?scope=group"))).toBe(true);

    const beforeLeavePanel = calls.length;
    await postWebhook({ op: 0, id: "GROUP_DEL_ROBOT:evt-leave-panel", t: "GROUP_DEL_ROBOT", d: { group_openid: "GRP_JOIN_SYNC" } });
    expect(calls.slice(beforeLeavePanel).some((c) => c.url.includes("/v2/panels?scope=group"))).toBe(true);
    const groupsAfterLeave = await readQqBotGroupsState(env.DB, "shop", botId);
    expect(groupsAfterLeave.some((g) => g.groupOpenId === "GRP_JOIN_SYNC")).toBe(false);
    const chatsAfterLeave = await call("GET", `/api/v1/merchant/bots/${botId}/chats`, OWNER);
    expect((chatsAfterLeave.body.chats as Array<{ channel: string }>).some((c) => c.channel === "qqbot:GRP_JOIN_SYNC")).toBe(false);

    // D10. Staff member permission updates, web/staff qqbot binding, and staff player identity CRUD schedule c2c panel sync via executionCtx
    sqlite.run("INSERT INTO users(id,role,created_at,updated_at) VALUES ('u_staff2','user',?,?), ('u_player2','user',?,?)", [NOW, NOW, NOW, NOW]);
    sqlite.run("INSERT INTO players(shop_id,id,status,privacy_mode,created_at) VALUES ('shop','p-staff2','active',0,?), ('shop','p-pl2','active',0,?)", [NOW, NOW]);
    sqlite.run("INSERT INTO player_identities(shop_id,player_id,provider,subject,created_at) VALUES ('shop','p-staff2','web-account','u_staff2',?), ('shop','p-staff2','qqbot','OPENID_STAFF2',?)", [NOW, NOW]);
    const waitPromises: Promise<unknown>[] = [];
    const callWithCtx = async (method: string, path: string, body?: unknown) => {
      const waitUntil = (p: Promise<unknown>) => { waitPromises.push(p); };
      const res = await app.fetch(
        new Request(`https://prism.test${path}`, {
          method,
          headers: { authorization: `Bearer ${OWNER}`, "content-type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
        env,
        { waitUntil, passThroughOnException: () => {} } as unknown as ExecutionContext,
      );
      await Promise.allSettled(waitPromises.splice(0));
      return { status: res.status, body: ((await res.json()) as any)?.data };
    };

    const beforeMemberSync = calls.length;
    expect((await callWithCtx("POST", "/api/v1/merchant/shop-members", { shopId: "shop", user: "u_staff2", role: "staff", permissions: ["players.read"] })).status).toBe(200);
    expect(calls.slice(beforeMemberSync).some((c) => c.url.includes("/v2/panels?scope=c2c"))).toBe(true);

    const beforeStaffBind = calls.length;
    const staffBindRes = await callWithCtx("POST", `/api/v1/shops/shop-code/staff/players/p-pl2/identities`, { provider: "qqbot", subject: "OPENID_PL2" });
    expect(staffBindRes.status).toBe(201);
    expect(calls.slice(beforeStaffBind).some((c) => c.url.includes("/v2/panels?scope=c2c"))).toBe(true);

    const beforeStaffDelId = calls.length;
    expect((await callWithCtx("DELETE", `/api/v1/shops/shop-code/staff/players/p-pl2/identities/qqbot/OPENID_PL2`)).status).toBe(200);
    expect(calls.slice(beforeStaffDelId).some((c) => c.url.includes("/v2/panels?scope=c2c"))).toBe(true);

    const codeForPlayer = await call("POST", "/api/v1/shops/shop-code/platform-binding", OWNER);
    expect(codeForPlayer.status).toBe(200);
    const beforeConfirmSync = calls.length;
    const confirmRes = await callWithCtx("POST", "/api/v1/shops/shop-code/staff/platform-binding/confirm", {
      code: codeForPlayer.body.code,
      provider: "qqbot",
      subject: "OPENID_OWNER_BOUND",
    });
    expect(confirmRes.status).toBe(200);
    expect(calls.slice(beforeConfirmSync).some((c) => c.url.includes("/v2/panels?scope=c2c"))).toBe(true);

    expect((await callWithCtx("POST", `/api/v1/shops/shop-code/staff/players/p-pl2/identities`, { provider: "qqbot", subject: "OPENID_PL2_DEL" })).status).toBe(201);
    const beforeDelPlayer = calls.length;
    expect((await callWithCtx("DELETE", `/api/v1/shops/shop-code/staff/players/p-pl2`, {})).status).toBe(200);
    expect(calls.slice(beforeDelPlayer).some((c) => c.url.includes("/v2/panels?scope=c2c"))).toBe(true);

    // D11. bot_webhook_dedup cron purge & single-bot delete cleanup
    const futureIso = new Date(Date.now() + 300_000).toISOString();
    const pastIso = new Date(Date.now() - 10_000).toISOString();
    sqlite.run("INSERT INTO bot_webhook_dedup(bot_id,event_key,expires_at) VALUES (?, 'expired-evt', ?), (?, 'live-evt', ?)", [botId, pastIso, botId, futureIso]);
    await purgeExpiredPlatformState(env, new Date());
    const remainingDedupKeys = sqlite
      .query<{ event_key: string }, [string]>("SELECT event_key FROM bot_webhook_dedup WHERE bot_id=?")
      .all(botId)
      .map((r) => r.event_key);
    expect(remainingDedupKeys).not.toContain("expired-evt");
    expect(remainingDedupKeys).toContain("live-evt");

    sqlite.run("INSERT OR REPLACE INTO shop_bot_state(shop_id,bot_id,key,value_json,updated_at) VALUES ('shop',?,'qq_status','{}',?)", [botId, NOW]);
    expect((await call("DELETE", `/api/v1/merchant/bots/${botId}`, OWNER, {})).status).toBe(200);
    expect(sqlite.query("SELECT COUNT(*) AS n FROM bot_webhook_dedup WHERE bot_id=?").get(botId)).toEqual({ n: 0 });
    expect(sqlite.query("SELECT COUNT(*) AS n FROM shop_bot_state WHERE bot_id=?").get(botId)).toEqual({ n: 0 });
  });

  it("enforces public-group staff privacy/ID masking, multi-word device/table commands, staff /下桌 <playerId>, /show off-button ACL, and cross-group botChannel propagation", async () => {
    const { sqlite, app, env, call } = await fixture();
    const appId = "66666666";
    const clientSecret = "DG5g3B4j9X2KOErG";

    // Enable shop privacy mode and create staff, privacy-enabled active player, and a regular non-staff player.
    sqlite.run(
      "INSERT INTO app_settings(shop_id,key,value_json,updated_at) VALUES ('shop','player.privacy',?,?)",
      [JSON.stringify({ enabled: true }), NOW],
    );
    sqlite.run("INSERT INTO players(shop_id,id,status,privacy_mode,created_at) VALUES ('shop','p-staff','active',0,?)", [NOW]);
    sqlite.run("INSERT INTO player_identities(shop_id,player_id,provider,subject,created_at) VALUES ('shop','p-staff','web-account','owner-user',?)", [NOW]);
    sqlite.run("INSERT INTO player_identities(shop_id,player_id,provider,subject,names_json,created_at) VALUES ('shop','p-staff','qqbot','STAFF_QQ',?,?)", [JSON.stringify({ default: "店员QQ" }), NOW]);

    sqlite.run("INSERT INTO players(shop_id,id,status,privacy_mode,created_at) VALUES ('shop','p-secret','active',1,?)", [NOW]);
    sqlite.run("INSERT INTO player_identities(shop_id,player_id,provider,subject,names_json,created_at) VALUES ('shop','p-secret','qqbot','SECRET_QQ',?,?)", [JSON.stringify({ default: "隐私选手" }), NOW]);
    sqlite.run(
      "INSERT INTO sessions(shop_id,id,player_id,started_at,status,payment_status,pricing_config_ids_json) VALUES ('shop','s-secret','p-secret',?,'active','unpaid',?)",
      [NOW, JSON.stringify(["base"])],
    );

    sqlite.run("INSERT INTO players(shop_id,id,status,privacy_mode,created_at) VALUES ('shop','p-guest','active',0,?)", [NOW]);
    sqlite.run("INSERT INTO player_identities(shop_id,player_id,provider,subject,names_json,created_at) VALUES ('shop','p-guest','qqbot','GUEST_QQ',?,?)", [JSON.stringify({ default: "路人甲" }), NOW]);
    sqlite.run("INSERT INTO asset_holdings(shop_id,id,player_id,asset_type,asset_code,quantity) VALUES ('shop','h-guest','p-guest','currency','paid',5000)");
    sqlite.run("INSERT INTO asset_holdings(shop_id,id,player_id,asset_type,asset_code,quantity) VALUES ('shop','h-staff','p-staff','currency','paid',5000)");

    // Multi-word table ("Desk A 1") + multi-word HA power machine ("Maimai DX 1").
    sqlite.run("INSERT INTO machines(id,public_id,shop_id,name,hinata_url_encrypted,aliases_json,capacity) VALUES ('tbl-mw','tbl-mw-pub','shop','Desk A 1','','[]',4)");
    sqlite.run("INSERT INTO device_capabilities(shop_id,device_id,capability,config_json,secret_json,created_at,updated_at) VALUES ('shop','tbl-mw','table',?,'{}',?,?)", [JSON.stringify({ pricingConfigIds: ["base"] }), NOW, NOW]);

    const powerCreate = await call("POST", "/api/v1/merchant/machines", OWNER, {
      shopId: "shop",
      name: "Maimai DX 1",
      homeAssistant: { url: "https://ha.test", token: "ha-secret", entityId: "switch.maimai_dx_1" },
    });
    expect(powerCreate.status).toBe(201);
    const powerDevId = powerCreate.body.machine.id as string;
    sqlite.run(
      "INSERT INTO device_state(shop_id,device_id,capability,key,value_json,authority,changed_at) VALUES ('shop',?,'power','live',?,'observed',?)",
      [powerDevId, JSON.stringify({ state: "on", status: "idle" }), NOW],
    );

    const botRes = await call("POST", "/api/v1/merchant/bots", OWNER, {
      shopId: "shop",
      name: "综合回归 Bot",
      adapter: "qq_official",
      config: parseBotConfigV2({
        version: 2,
        entryPricing: { mode: "none", targetId: null },
        door: { passwordOnEntry: false, resourceId: null },
        connection: { adapter: "qq_official", qqOfficial: { appId, sandbox: false } },
        access: {
          defaultRole: "player",
          defaultCommandPreset: "all",
          defaultCommandPermissions: { off: "staff" },
          staffCommands: true,
          defaultIgnorePrivacy: false,
          chats: {
            "qqbot:GRP_ADMIN": { role: "admin" },
          },
        },
        commands: { defaultTemplates: {} },
        broadcasts: {
          idleReminderMinutes: 5,
          profiles: [
            {
              id: "prof-power",
              name: "电源通知",
              enabled: true,
              events: { "power.on.sent": { on: true, sources: ["bot"] } },
              templates: {},
            },
          ],
        },
      }),
      qqOfficialSecret: clientSecret,
    });
    expect(botRes.status).toBe(201);
    const botId = botRes.body.bot.id as string;
    const patchedSubs = await call("PATCH", `/api/v1/merchant/bots/${botId}`, OWNER, {
      config: {
        ...botRes.body.bot.config,
        access: {
          ...botRes.body.bot.config.access,
          chats: {
            "qqbot:GRP_PUBLIC": { role: "player", broadcastProfileIds: ["prof-power"] },
            "qqbot:GRP_ADMIN": { role: "admin", broadcastProfileIds: ["prof-power"] },
          },
        },
      },
    });
    expect(patchedSubs.status).toBe(200);
    const webhookPath = `/integration/qq-bot/${botRes.body.bot.publicId}`;

    const sent: Array<{ url: string; body: any }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://api.bot.qq.com/app/getAppAccessToken") {
        return new Response(JSON.stringify({ access_token: "reg-tok", expires_in: "7200" }), { status: 200 });
      }
      if (url.startsWith("https://ha.test/")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.includes("/v2/groups/") && url.endsWith("/info")) {
        return new Response(JSON.stringify({ code: 11253, message: "no perm" }), { status: 403 });
      }
      if (url.includes("/v2/panels")) {
        return new Response(JSON.stringify({ records: [], is_end: true }), { status: 200 });
      }
      sent.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
      return new Response(JSON.stringify({ id: "msg-ok", timestamp: NOW }), { status: 200 });
    }) as unknown as typeof fetch;

    const sendEvent = async (payload: Record<string, unknown>) => {
      const raw = JSON.stringify(payload);
      const ts = freshTs();
      const sig = signTestWebhook(clientSecret, ts, raw);
      const waits: Promise<unknown>[] = [];
      const res = await app.fetch(
        new Request(`https://prism.test${webhookPath}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-bot-appid": appId,
            "x-signature-timestamp": ts,
            "x-signature-ed25519": sig,
          },
          body: raw,
        }),
        env,
        { waitUntil: (p: Promise<unknown>) => { waits.push(p); }, passThroughOnException: () => {} } as unknown as ExecutionContext,
      );
      await Promise.allSettled(waits);
      return res;
    };

    // 1. Staff /list in a public player group MUST mask private players, omit internal playerId, and omit merchant player buttons.
    const beforePubList = sent.length;
    expect(
      (await sendEvent({
        op: 0,
        id: "evt-pub-staff-list",
        t: "GROUP_AT_MESSAGE_CREATE",
        d: { id: "M_PUB_SL", group_openid: "GRP_PUBLIC", content: "/list", author: { id: "STAFF_QQ", member_openid: "STAFF_QQ" } },
      })).status,
    ).toBe(200);
    const pubListMsg = sent.slice(beforePubList).find((m) => m.url.includes("/GRP_PUBLIC/"));
    expect(pubListMsg?.body?.markdown?.content).toContain("匿名玩家");
    expect(pubListMsg?.body?.markdown?.content).not.toContain("隐私选手");
    expect(pubListMsg?.body?.markdown?.content).not.toContain("p-secret");
    const pubButtons = (pubListMsg?.body?.keyboard?.content?.rows ?? []).flatMap((r: any) => r.buttons ?? []);
    expect(pubButtons.some((b: any) => b.action?.data?.includes("p-secret"))).toBe(false);

    // 2. Staff /list in private C2C chat unmasks private players and includes internal playerId.
    const beforeC2cList = sent.length;
    expect(
      (await sendEvent({
        op: 0,
        id: "evt-c2c-staff-list",
        t: "C2C_MESSAGE_CREATE",
        d: { id: "M_C2C_SL", content: "/list", author: { id: "STAFF_QQ", user_openid: "STAFF_QQ" } },
      })).status,
    ).toBe(200);
    const c2cListMsg = sent.slice(beforeC2cList).find((m) => m.url.includes("/v2/users/STAFF_QQ/") && m.body?.msg_type === 2);
    expect(c2cListMsg?.body?.markdown?.content).toContain("p-secret");
    expect(c2cListMsg?.body?.markdown?.content).not.toContain("匿名玩家");

    // 3. /show Maimai DX 1 matches multi-word device name and omits "关 Maimai DX 1" button for non-staff player when off="staff".
    const beforeShow = sent.length;
    expect(
      (await sendEvent({
        op: 0,
        id: "evt-show-mw",
        t: "GROUP_AT_MESSAGE_CREATE",
        d: { id: "M_SHOW_MW", group_openid: "GRP_PUBLIC", content: "/show Maimai DX 1", author: { id: "GUEST_QQ", member_openid: "GUEST_QQ" } },
      })).status,
    ).toBe(200);
    const showMsg = sent.slice(beforeShow).find((m) => m.url.includes("/GRP_PUBLIC/"));
    expect(showMsg?.body?.markdown?.content).toContain("Maimai DX 1");
    const showButtons = (showMsg?.body?.keyboard?.content?.rows ?? []).flatMap((r: any) => r.buttons ?? []);
    expect(showButtons.some((b: any) => b.render_data?.label?.includes("关 "))).toBe(false);

    // 4. Multi-word table /table.join Desk A 1 + staff /下桌 <playerId> + staff /下桌 <tableName>.
    const beforeJoinMw = sent.length;
    expect(
      (await sendEvent({
        op: 0,
        id: "evt-join-mw",
        t: "GROUP_AT_MESSAGE_CREATE",
        d: { id: "M_JOIN_MW", group_openid: "GRP_PUBLIC", content: "/table.join Desk A 1", author: { id: "GUEST_QQ", member_openid: "GUEST_QQ" } },
      })).status,
    ).toBe(200);
    expect(sent.slice(beforeJoinMw)[0]?.body?.markdown?.content).toContain("Desk A 1");

    const beforeTableCheck1 = sent.length;
    await sendEvent({
      op: 0,
      id: "evt-tlist-1",
      t: "GROUP_AT_MESSAGE_CREATE",
      d: { id: "M_TL_1", group_openid: "GRP_ADMIN", content: "/table.list", author: { id: "STAFF_QQ", member_openid: "STAFF_QQ" } },
    });
    expect(sent.slice(beforeTableCheck1)[0]?.body?.markdown?.content).toContain("路人甲");
    expect(sent.slice(beforeTableCheck1)[0]?.body?.markdown?.content).toContain("1/4");

    const beforeStaffLeaveTarget = sent.length;
    expect(
      (await sendEvent({
        op: 0,
        id: "evt-leave-target",
        t: "GROUP_AT_MESSAGE_CREATE",
        d: { id: "M_LEAVE_T", group_openid: "GRP_ADMIN", content: "/下桌 p-guest", author: { id: "STAFF_QQ", member_openid: "STAFF_QQ" } },
      })).status,
    ).toBe(200);
    expect(sent.slice(beforeStaffLeaveTarget)[0]?.body?.markdown?.content).toContain("Desk A 1");

    const beforeTableCheck2 = sent.length;
    await sendEvent({
      op: 0,
      id: "evt-tlist-2",
      t: "GROUP_AT_MESSAGE_CREATE",
      d: { id: "M_TL_2", group_openid: "GRP_ADMIN", content: "/table.list", author: { id: "STAFF_QQ", member_openid: "STAFF_QQ" } },
    });
    expect(sent.slice(beforeTableCheck2)[0]?.body?.markdown?.content).not.toContain("路人甲");
    expect(sent.slice(beforeTableCheck2)[0]?.body?.markdown?.content).toContain("0/4");

    const beforeStaffJoinMw = sent.length;
    expect(
      (await sendEvent({
        op: 0,
        id: "evt-staff-join-mw",
        t: "GROUP_AT_MESSAGE_CREATE",
        d: { id: "M_SJOIN_MW", group_openid: "GRP_ADMIN", content: "/table.join Desk A 1", author: { id: "STAFF_QQ", member_openid: "STAFF_QQ" } },
      })).status,
    ).toBe(200);
    expect(sent.slice(beforeStaffJoinMw)[0]?.body?.markdown?.content).toContain("Desk A 1");

    const beforeStaffLeaveSelf = sent.length;
    expect(
      (await sendEvent({
        op: 0,
        id: "evt-staff-leave-mw",
        t: "GROUP_AT_MESSAGE_CREATE",
        d: { id: "M_SLEAVE_MW", group_openid: "GRP_ADMIN", content: "/下桌 Desk A 1", author: { id: "STAFF_QQ", member_openid: "STAFF_QQ" } },
      })).status,
    ).toBe(200);
    expect(sent.slice(beforeStaffLeaveSelf)[0]?.body?.markdown?.content).toContain("Desk A 1");

    const beforeTableCheck3 = sent.length;
    await sendEvent({
      op: 0,
      id: "evt-tlist-3",
      t: "GROUP_AT_MESSAGE_CREATE",
      d: { id: "M_TL_3", group_openid: "GRP_ADMIN", content: "/table.list", author: { id: "STAFF_QQ", member_openid: "STAFF_QQ" } },
    });
    expect(sent.slice(beforeTableCheck3)[0]?.body?.markdown?.content).not.toContain("店员QQ");
    expect(sent.slice(beforeTableCheck3)[0]?.body?.markdown?.content).toContain("0/4");

    // 5. /on Maimai DX 1 via bot skips echo to originating GRP_PUBLIC (`botChannel`) while announcing to GRP_ADMIN.
    const beforePower = sent.length;
    expect(
      (await sendEvent({
        op: 0,
        id: "evt-power-mw",
        t: "GROUP_AT_MESSAGE_CREATE",
        d: { id: "M_PWR_MW", group_openid: "GRP_PUBLIC", content: "/on Maimai DX 1", author: { id: "SECRET_QQ", member_openid: "SECRET_QQ" } },
      })).status,
    ).toBe(200);
    const powerSent = sent.slice(beforePower);
    const pubPowerMsgs = powerSent.filter((m) => m.url.includes("/GRP_PUBLIC/"));
    const adminPowerMsgs = powerSent.filter((m) => m.url.includes("/GRP_ADMIN/"));
    expect(pubPowerMsgs).toHaveLength(1); // Only the command reply, NO duplicate announcement
    expect(pubPowerMsgs[0]?.body?.markdown?.content).toContain("Maimai DX 1");
    expect(adminPowerMsgs).toHaveLength(1); // Proactive announcement delivered to other subscribed group
    expect(adminPowerMsgs[0]?.body?.markdown?.content).toContain("Maimai DX 1");
  });
});

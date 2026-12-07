import { shopRepositories } from "../../events/shop-repositories.js";
import { errorNotice } from "../../notices.js";
import { PrismDomainError, parsePlatformBindingPolicyJson } from "@prism/core";
import { dismissShopReceipt, readShopReceipt, shopCartFrom, shopCartQuote } from "../../resources/shop-cart.js";
import { readShopStock } from "../../resources/shop-stock.js";
import { checkResourceLocation } from "../../middleware/geo.js";
import { pageUi } from "../../resources/page-ui.js";
import { exchangeShopProduct, exchangeShopCart } from "../../resources/shop-exchange.js";
import { getShopForMachine, requireShopPlayer } from "./machine-login.js";
import { runPlayerOperation } from "../shops/player-operation.js";
import { jsonError } from "../../http.js";
import type { ShopConfig } from "../../resources/capabilities/catalog.js";
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { AppBindings } from "../../bindings.js";
import { optionalUser } from "../../middleware/auth.js";
import type { Notice } from "../../notices.js";
import { requestLocale } from "../../notices.js";
import { withReadScope } from "../../read-scope.js";
import { coinLimit, ioConnected } from "../../resources/capabilities/cabinet.js";
import { readDeviceState } from "../../resources/capabilities/device-state.js";
import type { Page } from "@prism/page-protocol";
import { pageCode, renderPage } from "../../resources/page.js";
import { hinataConfigOf, loadResource, publicCapabilities } from "../../resources/resource.js";
import { activePlayerId, playerLauncherOf, readGames } from "../../resources/games.js";
import { isLocationCheckRequired, parseShopLocationSettings, resolveEffectiveLocationPolicy } from "../../resources/location.js";
import { listShopBeacons } from "../../resources/nodes.js";
import { tableState } from "./table.js";
import { readGate } from "./resource-session.js";
import { resolveResourceTicket, type ScannedResource } from "./resource-ticket.js";
import { recordResourceVisit } from "./resource-visit.js";
import { ACCOUNT_PROFILES_SQL } from "../../resources/account-profiles.js";
import { accountBindingProgress, accountBindingSql } from "../../resources/platform-identities.js";
import { shopBillsSql } from "../../resources/billed-sql.js";

type C = Context<AppBindings, any, any>;

const NO_CAPABILITIES = { power: false, climate: false, card: false, coin: false, door: false, table: false };

/**
 * Reads what the page depends on and renders it. A read asks nothing it will not
 * show: a player still confirming costs no device reads, and the books are read
 * only when a coin button is on the page. Only a direct-connected IO has a link to read.
 */
export function readPage(c: C, machine: ScannedResource): Promise<Page> {
  return withReadScope(async () => {
    const shopId = machine.shop_id;
    const device = await loadResource(c.env.DB, shopId, machine.id);
    const capabilities = device ? publicCapabilities(device) : NO_CAPABILITIES;
    const io = device ? hinataConfigOf(device) : null;
    const user = optionalUser(c);
    const launcher = playerLauncherOf(device);
    const needsPlayer = !!user && (Object.values(capabilities).some(Boolean) || !!machine.billed || !!launcher);
    const gated = needsPlayer ? await readGate(c, machine, device) : null;
    const ready = gated?.gate === "ready";
    const state = ready && device && (capabilities.power || capabilities.climate)
      ? await readDeviceState({ db: c.env.DB, env: c.env, shopId }, device)
      : null;
    const ioWaiting = !!ready && !!device && io?.transport === "embedded" && (capabilities.card || capabilities.coin)
      && state?.power !== "off" && !(await ioConnected(c.env.DB, shopId, device.id));
    const coinButton = ready && device && capabilities.coin && state?.power !== "off" && !ioWaiting;
    const bindingPolicy = parsePlatformBindingPolicyJson(machine.binding_policy_json);
    const bindingSql = accountBindingSql(bindingPolicy);
    const [games, coin, table, billing] = await Promise.all([
      ready && user && device && launcher && state?.power !== "off"
        ? activePlayerId(c.env.DB, shopId, user.id).then((playerId) =>
            readGames({ db: c.env.DB, env: c.env, shopId, device, host: launcher, playerId }))
        : null,
      coinButton ? coinLimit(c.env.DB, shopId, device) : null,
      ready && device && capabilities.table ? tableState(c, machine, undefined, device) : null,
      user
        ? c.env.DB.prepare(
            `SELECT
               EXISTS(
                 SELECT 1 FROM ${ACCOUNT_PROFILES_SQL} a
                 JOIN sessions s ON s.shop_id=a.shop_id AND s.player_id=a.player_id AND s.status='active'
                 WHERE a.shop_id=? AND a.user_id=?
               ) AS active,
               ${shopBillsSql("?")} AS bills,
               COALESCE((SELECT identity_binding_required FROM shop_billing_settings WHERE shop_id=?), 0) AS bindingRequired,
               ${bindingSql.sql} AS identityBound`,
          )
            .bind(shopId, user.id, shopId, shopId, ...bindingSql.binds(shopId, user.id))
            .first<{ active: number; bills: number; bindingRequired: number; identityBound: number }>()
        : null,
    ]);
    const needsBinding = !!billing?.bindingRequired && !billing?.identityBound;
    const bindingBlockId =
      user &&
      bindingPolicy.mode === "all" &&
      bindingPolicy.providers.length > 1 &&
      (gated?.gate === "binding" || needsBinding)
        ? await accountBindingProgress(c.env.DB, shopId, user.id, bindingPolicy).then((progress) =>
            progress.missingProviders.length > 0 ? `binding:${progress.missingProviders.join(",")}` : undefined,
          )
        : undefined;
    const locationSettings = parseShopLocationSettings(machine.location_settings_json);
    const checkinRequired = !!gated?.shop && isLocationCheckRequired({
      shop: gated.shop, action: "checkin", settings: locationSettings, deviceId: machine.id,
    });
    const machineRequired = !!gated?.shop && isLocationCheckRequired({
      shop: gated.shop, action: "machine", settings: locationSettings, deviceId: machine.id,
    });
    const beacons = (checkinRequired || machineRequired) ? await listShopBeacons(c.env.DB, shopId) : [];
    const checkinPolicy = gated?.shop
      ? resolveEffectiveLocationPolicy({ shop: gated.shop, action: "checkin", settings: locationSettings, beacons, deviceId: machine.id })
      : null;
    const machinePolicy = gated?.shop
      ? resolveEffectiveLocationPolicy({ shop: gated.shop, action: "machine", settings: locationSettings, beacons, deviceId: machine.id })
      : null;
    const shopDefinitions = device?.capabilities.has("shop")
      ? await c.env.DB.prepare("SELECT type,code,name FROM asset_definitions WHERE shop_id=?").bind(shopId).all<{ type: string; code: string; name: string }>() : null;
    const shopConfig = device?.capabilities.get("shop")?.config as ShopConfig | undefined;
    const [shopReceipt, shopStock] = shopConfig && user ? await Promise.all([
      readShopReceipt(c.env.DB, shopId, machine.id, user.id), readShopStock(c.env.DB, shopId, machine.id),
    ]) : [undefined, undefined];
    return renderPage({
      locale: requestLocale(c.req.header("accept-language")),
      head: {
        shop: machine.shop_name, shopCode: machine.shop_public_id, heroUrl: machine.shop_hero_url,
        resource: machine.name, publicId: machine.public_id,
      },
      billingActive: !!billing?.active,
      shopBills: !!billing?.bills,
      identityBindingRequired: !!(gated?.shop.identity_binding_required || billing?.bindingRequired),
      needsBinding,
      ...(bindingBlockId ? { bindingBlockId } : {}),
      privacyModeEnabled: !!machine.privacy_mode_enabled,
      capabilities,
      shop: shopConfig,
      shopOrder: shopReceipt,
      shopStock,
      shopQuote: shopConfig ? await shopCartQuote(shopConfig) : undefined,
      shopAssetNames: Object.fromEntries((shopDefinitions?.results ?? []).map(a => [JSON.stringify([a.type, a.code]), a.name])),
      billed: !!machine.billed,
      cardCapture: capabilities.card && io?.transport === "embedded" && !!io.channel,
      geo: {
        checkin: checkinPolicy?.mode === "gps",
        machine: machinePolicy?.mode === "gps",
      },
      signedIn: !!user,
      gate: gated?.gate ?? "ready",
      billing: gated?.billing ?? null,
      power: state?.power ?? null,
      climate: state?.climate ?? null,
      coinFull: coin === "full",
      ioWaiting,
      table,
      // Before the player is in, the games only decide that there is something to sign in for.
      games: games ?? (launcher ? { ready: false, program: null, running: null, runningStartable: false, others: [] } : null),
    });
  });
}

const actionBody = z.object({
  ticket: z.string().min(1),
  operationId: z.string().uuid(),
  action: z.string().min(1).max(40),
  /** What the block gave for this action, and `consent` when it required agreeing. */
  payload: z.record(z.string(), z.unknown()).optional(),
  location: z.unknown().optional(),
});

/** Which existing route carries out an action, with what it expects. */
function routeOf(machine: ScannedResource, body: z.infer<typeof actionBody>) {
  const { ticket, operationId, action, location, payload } = body;
  if (action === "entry")
    return { path: `/api/v1/shops/${encodeURIComponent(machine.shop_public_id)}/player/session/start`, json: { ...payload, ticket, operationId, location } };
  // A swipe takes its coordinates at the top level.
  if (action === "card.swipe")
    return { path: "/api/v1/machines/login", json: { ...payload, ...(location && typeof location === "object" ? location : {}), ticket, operationId } };
  return { path: "/api/v1/devices/session/actions", json: { ...payload, ticket, operationId, action, location } };
}

type Answer = {
  data?: {
    notices?: Notice[];
    temporaryPassword?: string;
    expiresAt?: string;
    door?: { temporaryPassword?: string; expiresAt?: string; notice?: Notice };
  };
  error?: { notice?: Notice };
};

/**
 * Reading the page, and acting on it. An action runs through the route that has
 * always done it, as a request of its own, so everything hung on that route
 * applies here too: repeat protection, rate limits, the Live Activity bridge. It
 * answers with the page as it now stands.
 *
 * A refusal is an ordinary answer: the player is told why, under the button they
 * pressed, and the page shows the state that caused it. Only what the page cannot
 * answer stays an error: the ticket or sign-in has gone, or the server failed.
 */
export function createResourcePageRouter(
  dispatch: (c: C, request: Request) => Promise<Response>,
) {
  const router = new Hono<AppBindings>();

  router.get("/session/page", async (c) => {
    const ticket = c.req.query("ticket") ?? "";
    const machine = await resolveResourceTicket(c, ticket);
    await recordResourceVisit(c, machine, ticket);
    return c.json(await readPage(c, machine));
  });

  router.post("/session/action", async (c) => {
    const body = actionBody.parse(await c.req.json());
    const machine = await resolveResourceTicket(c, body.ticket);
    if (body.action === "shop.catalog" || body.action === "shop.checkout") {
      const shop = await getShopForMachine(c, machine.shop_public_id);
      const player = await requireShopPlayer(c, shop);
      const user = optionalUser(c)!;
      const device = await loadResource(c.env.DB, shop.id, machine.id);
      const gate = await readGate(c, machine, device);
      if (gate.gate !== "ready" || !device?.enabled) jsonError(403, "当前不可兑换", "FORBIDDEN");
      const config = device?.capabilities.get("shop")?.config as ShopConfig | undefined;
      if (!config) jsonError(404, "小卖铺不存在", "NOT_FOUND");
      // The receipt's way back to the catalog.
      if (body.action === "shop.catalog") {
        await dismissShopReceipt(c.env.DB, shopRepositories({ db: c.env.DB, env: c.env, shopId: shop.id }).events, shop.id, machine.id, player.id, user.id);
        return c.json({ ok: true, page: await readPage(c, machine), notices: [] });
      }
      const sent = shopCartFrom(body.payload ?? {});
      return runPlayerOperation(c, shop.id, body.action, body, async () => {
        await checkResourceLocation({ db: c.env.DB, shop, action: "machine", deviceId: machine.id, location: body.location });
        const quote = z.string().parse(body.payload?.quote);
        try {
          await exchangeShopCart(c.env, shop.id, player.id, body.operationId, machine.id, config, user.id, sent, quote);
        } catch (error) {
          if (!(error instanceof PrismDomainError) || error.code !== "SHOP_OUT_OF_STOCK") throw error;
          // Someone got there first: the page that comes back holds the cart to what is left. A toast,
          // since the button it would sit by is gone if nothing is.
          const notice = errorNotice({ code: error.code, message: error.message, status: 409 }, requestLocale(c.req.header("accept-language")));
          return c.json({ ok: false, page: await readPage(c, machine), notices: [{ ...notice, presentation: "toast" as const }] });
        }
        return c.json({ ok: true, page: await readPage(c, machine), notices: [] });
      });
    }
    if (body.action === "shop.exchange") {
      const shop = await getShopForMachine(c, machine.shop_public_id);
      const player = await requireShopPlayer(c, shop);
      const device = await loadResource(c.env.DB, shop.id, machine.id);
      const gate = await readGate(c, machine, device);
      if (gate.gate !== "ready" || !device?.enabled) jsonError(403, "当前不可兑换", "FORBIDDEN");
      const config = device?.capabilities.get("shop")?.config as ShopConfig | undefined;
      const product = config?.products.find(p => p.id === body.payload?.productId);
      if (!product) jsonError(404, "商品不存在", "NOT_FOUND");
      return runPlayerOperation(c, shop.id, "shop.exchange", body, async () => {
        await checkResourceLocation({ db: c.env.DB, shop, action: "machine", deviceId: machine.id, location: body.location });
        await exchangeShopProduct(c.env, shop.id, player.id, body.operationId, machine.id, product);
        const page = await readPage(c, machine);
        page.blocks.unshift(pageUi.text("exchange-success", product.delivery.kind === "physical"
          ? `兑换成功，请自行取走「${product.name}」。${product.delivery.instructions}`
          : `兑换成功，「${product.name}」已发放至背包。`));
        return c.json({ ok: true, page, notices: [] });
      });
    }
    const { path, json } = routeOf(machine, body);
    const headers = new Headers(c.req.raw.headers);
    headers.delete("content-length");
    headers.set("content-type", "application/json");
    const answered = await dispatch(c, new Request(new URL(path, c.req.url), { method: "POST", headers, body: JSON.stringify(json) }));
    const answer = (await answered.json().catch(() => ({}))) as Answer;
    if (!answered.ok) {
      const flow = answer.error?.notice?.flow;
      if (answered.status >= 500 || flow === "expired" || flow === "signin")
        return c.json({ error: answer.error }, answered.status as never);
      return c.json({ ok: false, page: await readPage(c, machine), notices: answer.error?.notice ? [answer.error.notice] : [] });
    }
    const data = answer.data ?? {};
    const door = data.door ?? data;
    const failed = data.door?.notice;
    return c.json({
      ok: true,
      page: await readPage(c, machine),
      notices: [...(data.notices ?? []), ...(failed ? [failed] : [])],
      ...(door.temporaryPassword && door.expiresAt
        ? { code: pageCode(requestLocale(c.req.header("accept-language")), { temporaryPassword: door.temporaryPassword, expiresAt: door.expiresAt }) }
        : {}),
    });
  });

  return router;
}

import { eventStoreForSubscriber } from "./shop-repositories.js";
/**
 * Who listens to what happens at a shop's devices.
 *
 * Every event the device bus writes passes this list (`dispatcher.ts`). A
 * module that reacts to events is added here once, saying which event names it
 * hears and whether it must finish before the caller is answered.
 *
 * Not here, on purpose:
 * - what an action's caller is answered with (the device's state read back
 *   after a power or climate action): that is part of doing the action;
 * - what the shop hub tells from its own memory (Home Assistant power changes
 *   merged per switch, the idle rule's power-offs and warnings);
 * - a table's seats: joining and leaving tell the table's pages
 *   themselves (`routes/platform/table.ts`).
 */
import { readGiftOrderProofs } from "../resources/self-service-gifts.js";
import { createD1Executor, type D1DatabaseLike } from "@prism/adapter-d1";
import { createDeviceEventRepository } from "@prism/storage-sql";
import type { Env } from "../bindings.js";
import { refreshActivityBill } from "../durable-objects/live-activity-billing.js";
import { machinePoweredOff, pagesChanged, shopHub, type HubCalls } from "../durable-objects/shop-hub-client.js";
import { pushSessionEvent } from "../routes/shops/live-activity-events.js";
import { capabilitySpec } from "../resources/capabilities/catalog.js";
import { createOccupancy } from "../resources/occupancy/service.js";
import {
  announcementKeyOf,
  botMessage,
  describeEventEffects,
  extractAnnouncementValues,
  type BotMessage,
} from "@prism/core";
import { resolveEffectLabelContext } from "./effect-context.js";
import { announce, eventPlayer } from "../resources/shop-events.js";
import { receiptMessage } from "../resources/bot-replies.js";
import { shopCurrencyName } from "../resources/bot.js";
import { capabilities } from "../resources/capabilities/catalog.js";
import type { IdleSignal } from "../resources/capabilities/idle-power.js";
import { cameOf, type AfterSubscriber, type EventSubscriber, type Heard, type InlineSubscriber } from "./dispatcher.js";
import { ACCOUNT_PROFILES_SQL } from "../resources/account-profiles.js";

/** What a subscriber is handed besides the events: the shop they happened at. */
export type EventContext = {
  db: D1DatabaseLike;
  env: Env;
  shopId: string;
  now?: () => Date;
  /**
   * The shop hub itself, when it wrote the events (its idle rule, its
   * watchers' reports, a bot's command). Listeners call it directly rather
   * than through its Durable Object, which cannot call itself.
   */
  hub?: HubCalls;
  /** The client that asked for what happened: it shows it already and is not pushed its own news. */
  initiatorClientId?: string | null;
  /** Destination where the initiating bot already answered this command, so announcements skip only that chat. */
  botChannel?: string | null;
  /** Human-readable group name (or "私聊") where the initiating bot command was run. */
  botChannelName?: string | null;
  /** Runs work after the caller is answered (the request's `waitUntil`), apart from the other listeners. */
  later?: (work: Promise<unknown>) => void;
};

/** Every request a device can be asked for (`ActionName`). */
const ACTIONS = Object.values(capabilities).flatMap((spec) => Object.keys(spec.actions));

/** A request the hardware took: what a player is billed for using may have just begun. */
const SENT = ACTIONS.map((action) => `${action}.sent`);

const actionOf = (heard: Heard) => (heard.event.kind === "result" && heard.type.endsWith(".sent") ? heard.event.name : null);

/** Whom a request was for: the player who asked, or the one staff acted for. */
const forPlayer = (heard: Heard) =>
  heard.event.playerId ?? (typeof heard.event.payload.forPlayerId === "string" ? heard.event.payload.forPlayerId : null);

/**
 * Who occupies a resource (`resources/occupancy`). Inline: billing, the idle
 * rule and the roster read stays, and what it concludes is heard by the rest.
 *
 * - `occupancy.seen`: a player the resource bills was seen on it.
 * - `occupancy.started`: that player was not on it before.
 */
export const occupancySubscriber: InlineSubscriber<EventContext> = {
  name: "occupancy",
  when: "inline",
  wants: "*",
  async run(context, heard, emit) {
    const { event } = heard;
    // Only what a device's own capability did or reported says who is at it.
    if (!event.deviceId || !capabilitySpec(event.capability)) return;
    const action = actionOf(heard);
    const observed = action
      ? { kind: "action" as const, action: action as never, playerId: forPlayer(heard) }
      : event.kind === "signal"
        ? { kind: "signal" as const, name: event.name, payload: event.payload, playerId: event.playerId }
        : null;
    if (!observed) return;
    const result = await createOccupancy({ db: context.db, env: context.env, shopId: context.shopId, ...(context.now ? { now: context.now } : {}) })
      .observe({ resourceId: event.deviceId, event: observed, deferStartCommit: true });
    if (!result.counted) return;
    emit(cameOf(heard, { capability: "occupancy", name: "occupancy.seen", playerId: observed.playerId }));
    if (!result.started || !result.effect) return;
    // Commit `occupancy.started` atomically with `resource_occupancies` mutations via ShopEventStore.
    const started = cameOf(heard, { capability: "occupancy", name: "occupancy.started", playerId: result.started.playerId });
    const nowFn = context.now ?? (() => new Date());
    // Handed on with `emit` below, so it is told here and now rather than on its own.
    const committed = await eventStoreForSubscriber({ db: context.db, shopId: context.shopId, now: nowFn }).commit({
      id: started.id,
      name: started.name,
      capability: started.capability,
      origin: started.origin,
      operationId: started.operationId,
      parentOperationId: started.parentOperationId,
      resourceId: started.deviceId,
      playerId: result.started.playerId,
      payload: started.payload,
      occurredAt: started.occurredAt,
      via: started.via,
    }, [result.effect]);
    emit(committed);
  },
};

/** Who a fact without a known player is about: a card nobody here owns. Anything else was staff. */
/** The transfers a purchase's receipts showed, a line each, for staff to find in their payment records. */
function paymentLines(payments: unknown): string {
  return (Array.isArray(payments) ? payments as Array<Record<string, unknown>> : []).map((payment) => `付款：${[
    payment.platform === "wechat" ? "微信" : payment.platform === "alipay" ? "支付宝" : "平台未识别",
    `订单号 ${payment.orderNumber ?? "未识别"}`,
    typeof payment.paymentTime === "string" ? payment.paymentTime.replace("T", " ") : "时间未识别",
    ...(typeof payment.amountCents === "number" ? [`${payment.amountCents / 100} 元`] : []),
  ].join(" · ")}\n`).join("");
}

async function shopWords(context: EventContext): Promise<{ currency: string; timeZone: string }> {
  const [currency, row] = await Promise.all([
    shopCurrencyName(context.db, context.shopId),
    // Where the shop's clock is kept, read as the tenant middleware reads it.
    context.db.prepare(
      "SELECT json_extract(value_json, '$.timeZone') AS time_zone FROM app_settings WHERE shop_id = ? AND key = 'store.profile'",
    ).bind(context.shopId).first<{ time_zone: string | null }>(),
  ]);
  return { currency, timeZone: row?.time_zone || "Asia/Shanghai" };
}

/**
 * What the shop's bots may announce: every event in `@prism/core`
 * (`announcementCatalog`) declares its own match rule, tags, label, and parameter
 * extractors (`extractAnnouncementValues`); only rich receipt/image bills
 * requiring async DB lookups (`shopWords`) are assembled here.
 */
export const announcementSubscriber: AfterSubscriber<EventContext> = {
  name: "bot-announcements",
  when: "after",
  wants: "*",
  async run(context, heard) {
    const keyed = heard.flatMap((one) => {
      const key = announcementKeyOf({ type: one.type, via: one.event.via?.channel ?? null, payload: one.event.payload });
      return key ? [{ one, key }] : [];
    });
    // Resources on one switch report switching together: one announcement names them all.
    const together = new Map<string, string[]>();
    const told = keyed.filter(({ one, key }) => {
      if (!key.startsWith("power.changed.") || !one.event.deviceId) return true;
      const at = `${key}@${one.event.occurredAt.toISOString()}`;
      const ids = together.get(at);
      together.set(at, [...(ids ?? []), one.event.deviceId]);
      return !ids;
    });
    if (!told.length) return;
    const devices = [...new Set(keyed.map(({ one }) => one.event.deviceId).filter((id): id is string => !!id))];
    const names = new Map((await context.db.prepare("SELECT id, name FROM machines WHERE shop_id = ? AND id IN (SELECT value FROM json_each(?))")
      .bind(context.shopId, JSON.stringify(devices)).all<{ id: string; name: string }>()).results.map((row) => [row.id, row.name]));
    const effectContext = await resolveEffectLabelContext(
      context.db,
      context.shopId,
      told.map(({ one }) => one.event),
      names,
    );
    let shop: Promise<{ currency: string; timeZone: string }> | undefined;

    for (const { one, key } of told) {
      const { event } = one;
      const { payload } = event;
      const who = await eventPlayer(context.db, context.shopId, forPlayer(one));
      // Somebody starting on a resource is news only when the shop knows who.
      if (key === "occupancy.started" && !who) continue;
      const describedEffects = describeEventEffects(event.effects, effectContext);
      const values: Record<string, string | BotMessage> = extractAnnouncementValues(key, {
        payload,
        operationId: event.operationId,
        via: event.via?.channel ?? null,
        effects: describedEffects,
      });
      if (key === "gift.purchased" || key === "gift.purchase.refused") {
        const bought = key === "gift.purchased";
        const proofsId = bought ? payload.orderId : payload.proofsId;
        values.bill = [
          ...botMessage(bought ? "充值购买（已发放）\n" : `⛔ 充值购买被拒绝（未发放）：${values.reason ?? ""}\n`, ...(who ? [who] : []),
            `\n项目：${payload.presentName}\n金额：${Number(payload.price) / 100} 元\n${bought ? `订单：${payload.orderId}\n` : ""}${paymentLines(payload.payments)}`),
          // The event names its receipts, which are too big to be kept in it.
          ...(typeof proofsId === "string" ? await readGiftOrderProofs(context.db, context.shopId, proofsId) : []).map((image) => ({ image })),
        ];
      }
      // A checkout is told as its bill, worded as the bot words its own checkout's; a refused one
      // by the bill as it stands when the balance fell short of it, otherwise in a line.
      if (key === "checkout.settled" || key === "checkout.refused") {
        const bill = payload.bill && typeof payload.bill === "object" ? payload.bill as Record<string, unknown> : null;
        const anonymousActor = event.via?.channel === "page" ? "玩家" : "店员";
        values.bill = bill
          ? receiptMessage(bill, {
            title: key === "checkout.settled" ? "🧾 结算账单" : `⛔ 结账失败：${values.reason ?? ""}`,
            preview: key === "checkout.refused", who: { player: who }, ...await (shop ??= shopWords(context)),
          })
          : key === "checkout.settled"
            ? botMessage("🧾 ", ...(who ? [who] : [anonymousActor]), ` 结账 ${values.amount ?? ""}`)
            : botMessage("⛔ ", ...(who ? [who] : [anonymousActor]), ` 结账失败：${values.reason ?? ""}`);
      }
      const ids = key.startsWith("power.changed.") && event.deviceId
        ? together.get(`${key}@${event.occurredAt.toISOString()}`) ?? [event.deviceId]
        : event.deviceId ? [event.deviceId] : [];
      await announce(context.env, context.shopId, {
        key,
        resourceId: event.deviceId ?? "",
        resourceName: ids.map((id) => names.get(id) ?? id).join("、"),
        player: who,
        via: event.via?.channel ?? null,
        // A bot has answered its own command already and does not announce it again in that chat.
        ...(event.via?.channel === "bot" && event.via.resourceId
          ? {
              botId: event.via.resourceId,
              ...(context.botChannel ? { botChannel: context.botChannel } : {}),
              ...(context.botChannelName ? { botChannelName: context.botChannelName } : {}),
            }
          : {}),
        ...(Object.keys(values).length ? { values } : {}),
      }, context.hub, event.occurredAt);
    }
  },
};

/**
 * A machine was told to switch off, which is all the platform can know: Home
 * Assistant answers the same whether or not it went dark. The hub starts
 * watching what the machine's IO does about it.
 */
export const powerOffSubscriber: AfterSubscriber<EventContext> = {
  name: "hub-power-off",
  when: "after",
  wants: ["power.off.sent"],
  async run(context, heard) {
    for (const { event } of heard) {
      if (event.deviceId) await machinePoweredOff(context.env, context.shopId, event.deviceId, context.hub);
    }
  },
};

/** A bill opening or closing: whether any is open is what the shop-empty timer goes by. */
const VISITS = new Set(["session.started", "session.stopped", "checkout.settled"]);

/** Paying at a cabinet, as its own books report it. */
const PAID = new Set(["cabinet.coin", "cabinet.consumed"]);

/** Requests that show someone using a device once the hardware takes them: a coin, a card sent. */
const USES = new Set(Object.values(capabilities).flatMap((spec) =>
  Object.entries(spec.actions).filter(([name, action]) => action?.countsAsPlay && !name.startsWith("power.")).map(([name]) => `${name}.sent`)));

/** What an event means to the idle timers (`resources/capabilities/idle-power.ts`), if anything. */
function idleSignalOf({ event, type }: Heard): IdleSignal | null {
  if (VISITS.has(type)) return { kind: "sessions" };
  // A seat taken or left holds or frees its table; the bills that moved with it may empty the shop.
  if (type === "seat.changed") return { kind: "seats" };
  if (type === "idle.settings.changed") return { kind: "settings" };
  if (!event.deviceId) return null;
  if (type === "power.on.sent") return { kind: "on", deviceId: event.deviceId };
  // The idle rule's own power-off is settled by the hub that made it, waiting for the device to confirm.
  if (type === "power.off.sent") return event.via?.channel === "system" ? null : { kind: "off", deviceId: event.deviceId };
  if (type === "power.keep.sent") return { kind: "keep", deviceId: event.deviceId };
  // An authorised card is one the resource bills its player for: `occupancy.seen`, their stay on it.
  if (type === "occupancy.seen") return { kind: "activity", deviceId: event.deviceId, stay: true };
  if (USES.has(type) || (event.kind === "signal" && event.origin === "device" && PAID.has(event.name)))
    return { kind: "activity", deviceId: event.deviceId };
  return null;
}

/**
 * The hub's idle timers hear what moves them and nothing else: a device
 * switched on starts its timer, switched off ends it, a coin or an authorised
 * card starts it again, `keep` holds it, and a bill opening or closing says
 * whether the shop is empty.
 */
export const idleTimerSubscriber: AfterSubscriber<EventContext> = {
  name: "hub-idle-timers",
  when: "after",
  wants: "*",
  async run(context, heard) {
    const signals: IdleSignal[] = [];
    const told = new Set<string>();
    for (const one of heard) {
      const signal = idleSignalOf(one);
      for (const each of signal ? [signal, ...(signal.kind === "seats" ? [{ kind: "sessions" } as const] : [])] : []) {
        const key = JSON.stringify(each);
        if (told.has(key)) continue;
        told.add(key);
        signals.push(each);
      }
    }
    if (signals.length) await (context.hub ?? shopHub(context.env, context.shopId))?.idleEvents(context.shopId, signals);
  },
};

/** What a kiosk has left moved: the pages open on it show it. */
export const kioskStockSubscriber: AfterSubscriber<EventContext> = {
  name: "kiosk-stock-pages",
  when: "after",
  wants: ["kiosk.exchanged", "stock.adjusted"],
  async run(context, heard) {
    const resources = new Set(heard.flatMap(({ event }) => (event.deviceId ? [event.deviceId] : [])));
    for (const device of resources) await pagesChanged(context.env, context.shopId, { device }, "stock", context.hub);
  },
};

/**
 * The shop's plans, prices, assets or settings changed: every open page shows
 * them, and every bill running on a phone is priced by them.
 */
export const shopChangedSubscriber: AfterSubscriber<EventContext> = {
  name: "shop-pages",
  when: "after",
  wants: [
    // The shop's details and the settings its pages follow.
    "shop.updated",
    "settings.updated",
    "billing.enabled",
    // Scheduling a price change moves no price; one taking effect does.
    "pricing_change.applied",
    ...(["pricing_plan", "pricing_effect", "asset_definition"] as const).flatMap((kind) =>
      (["created", "updated", "archived", "restored"] as const).map((what) => `${kind}.${what}` as const)),
  ],
  async run(context) {
    const { db, env, shopId } = context;
    await pagesChanged(env, shopId, { shop: true }, "shop");
    const live = await db.prepare(
      `SELECT DISTINCT a.player_id AS playerId FROM live_activity_tokens t
       JOIN ${ACCOUNT_PROFILES_SQL} a ON a.shop_id=t.shop_id AND a.user_id=t.user_id
       WHERE t.shop_id=? AND t.session_id IS NOT NULL`,
    ).bind(shopId).all<{ playerId: string }>();
    for (const { playerId } of live.results) {
      await pagesChanged(env, shopId, { player: playerId }, "billing");
      await refreshActivityBill(env, shopId, playerId, false, true);
    }
  },
};

/**
 * A player's bill or balance moved (`shop-facts.ts`), or the hardware took a
 * request made for them: their open pages read themselves again and their
 * phones' Live Activities follow. A visit starting or ending is pushed as
 * that; anything else refreshes the running bill.
 */
export const billingSubscriber: AfterSubscriber<EventContext> = {
  name: "billing-pages",
  when: "after",
  wants: [
    "session.started", "session.stopped", "checkout.settled", "wallet.adjusted", "assets.adjusted", "gift.redeemed", "gift.purchased", "kiosk.exchanged", "signup.granted",
    "player.changed", "player.deleted", "seat.changed", ...SENT,
  ],
  async run(context, heard) {
    const { env, shopId } = context;
    const ids = (value: unknown) => (Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : []);
    for (const one of heard) {
      const { event, type } = one;
      const playerId = event.kind === "result" ? forPlayer(one) : event.playerId;
      if (!playerId) continue;
      await pagesChanged(env, shopId, { player: playerId }, type === "seat.changed" ? "seat" : "billing", context.hub);
      const sessionIds = type === "checkout.settled" ? ids(event.payload.sessionIds)
        : type === "session.started" || type === "session.stopped" ? ids([event.payload.sessionId]) : [];
      if (sessionIds.length) {
        await pushSessionEvent({ env }, {
          shopId, playerId, sessionIds, event: type === "session.started" ? "start" : "end",
          initiatorClientId: context.initiatorClientId ?? null,
        }, undefined, context.later ? { later: context.later } : {});
      } else {
        await refreshActivityBill(env, shopId, playerId, false, true);
      }
    }
  },
};

export const eventSubscribers: readonly EventSubscriber<EventContext>[] = [
  occupancySubscriber,
  billingSubscriber,
  shopChangedSubscriber,
  kioskStockSubscriber,
  announcementSubscriber,
  powerOffSubscriber,
  idleTimerSubscriber,
];

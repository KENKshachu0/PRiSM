import { shopReads } from "../../events/shop-repositories.js";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { runPlayerOperation } from "../shops/player-operation.js";
import { withOperationLease } from "@prism/application";
import type { Session } from "@prism/core";
import type { AppBindings, TenantShop } from "../../bindings.js";
import { notice, requestLocale } from "../../notices.js";
import { can, loadResource } from "../../resources/resource.js";
import { createRuntimeBus } from "../../resources/capabilities/runtime.js";
import { readPower } from "../../resources/capabilities/device-state.js";
import { createCardStore } from "../../resources/cards.js";
import { clientIp, jsonError, nowIso } from "../../http.js";
import { requireUser } from "../../middleware/auth.js";
import { beaconSightingSchema, checkResourceLocation } from "../../middleware/geo.js";
import { enforceRateLimits, loginRateLimitRules } from "../../middleware/rate-limit.js";
import { getOrCreateShopDependencies } from "../../middleware/tenant.js";
import { reconnectImportedAccount } from "../shops/data/shop-data-accounts.js";
import { findShopByCode } from "../../resources/shop-lookup.js";
import { resolveResourceTicket } from "./resource-ticket.js";
import { accountHasPlatformIdentity, shopBindingPolicy } from "../../resources/platform-identities.js";
import { logger } from "../../log.js";
import { ACCOUNT_PROFILES_SQL, accountPlayerId } from "../../resources/account-profiles.js";

const log = logger("machine-login");

export const machineLoginRouter = new Hono<AppBindings>();
type C = Context<AppBindings, any, any>;

/**
 * What the player is told about a card: taken by the game, never taken, or —
 * through a relay that reports nothing — just sent.
 */
type CardOutcome = "read" | "not_read" | "sent";

const machineLoginSchema = z.object({
  cardId: z.string().min(1, "请选择卡片"),
  lat: z.number().gte(-90).lte(90).optional(),
  lng: z.number().gte(-180).lte(180).optional(),
  accuracy: z.number().min(0).max(10_000).optional(),
  beacons: z.array(beaconSightingSchema).max(64).optional(),
  ticket: z.string().min(1, "缺少会话凭证"),
  clientTimestamp: z.string().optional(),
  /** Sent again after a lost answer, this swipes once and gets the first answer back. */
  operationId: z.string().uuid().optional(),
});

export async function assertNotBanned(c: Pick<C, "env">, entries: Array<[string, string]>) {
  for (const [subjectType, subjectValue] of entries) {
    const found = await c.env.DB.prepare(
      "SELECT id FROM bans WHERE subject_type=? AND subject_value=? AND (expires_at IS NULL OR expires_at>?)",
    ).bind(subjectType,subjectValue,nowIso()).first();
    if (found) jsonError(403,"当前无法进行此操作","ACCESS_RESTRICTED");
  }
}

export async function getShopForMachine(c:C, shopCode:string): Promise<TenantShop> {
  const shop = await findShopByCode(c.env.DB,shopCode);
  if (!shop) jsonError(404,"没有找到这个店铺","SHOP_NOT_FOUND");
  c.set("responseTimeZone",shop.time_zone);
  await reconnectImportedAccount(c,shop.id);
  return shop;
}

export async function requireShopPlayer(c:C,shop:TenantShop):Promise<{id:string,status:string}> {
  const user=requireUser(c);
  const find=()=>c.env.DB.prepare(
    `SELECT p.id,p.status FROM ${ACCOUNT_PROFILES_SQL} a
      JOIN players p ON p.shop_id=a.shop_id AND p.id=a.player_id
      WHERE a.shop_id=? AND a.user_id=?`,
  ).bind(shop.id,user.id).first<{id:string;status:string}>();
  let player=await find();
  if(shop.identity_binding_required) {
    const bound=await accountHasPlatformIdentity(c.env.DB,shop.id,user.id,shopBindingPolicy(shop));
    if(!bound)jsonError(403,"请先绑定平台身份","PLATFORM_BINDING_REQUIRED");
  }
  if(!player) {
    const deps=getOrCreateShopDependencies(c.env.DB,shop,c.env.URL_ENCRYPTION_KEY,c.env);
    const repos=shopReads({db:c.env.DB,shopId:shop.id,id:()=>crypto.randomUUID(),now:()=>new Date()});
    player=await withOperationLease(
      {repository:repos.operationLocks,scope:"platform.membership",resourceId:user.id,now:()=>new Date()},
      async()=>{
        const current=await find();
        if(current)return current;
        const created=await deps.integrationCommands.resolveOrRegisterPlayerByIdentity({
          identity:{provider:"web-account",subject:user.id},autoRegister:true,
          displayName:user.displayName || user.username || "玩家",
        });
        // Registering by the `web-account` identity is what links the account.
        return {id:created.id,status:created.status};
      },
    );
  }
  if(player.status!=="active")jsonError(403,"店铺玩家资格已停用","PLAYER_DISABLED");
  return player;
}

/**
 * The player, once the scanned resource's plan is running for them. Using any
 * resource with a plan needs that, hardware or not; the page asks the player to
 * confirm first. Null for a free resource, which needs no player for billing.
 */
export async function requireResourcePlan(c:C,shop:TenantShop,resourceId:string):Promise<{playerId:string;session:Session}|null> {
  const deps=getOrCreateShopDependencies(c.env.DB,shop,c.env.URL_ENCRYPTION_KEY,c.env);
  const knownPlayerId=await accountPlayerId(c.env.DB,shop.id,requireUser(c).id);
  if(!await deps.resourceBilling.planOf(resourceId,knownPlayerId??undefined))return null;
  const player=await requireShopPlayer(c,shop);
  const session=await deps.resourceBilling.activeSession({resourceId,playerId:player.id});
  if(!session)jsonError(403,"请先确认开始计费","CHECKIN_REQUIRED");
  return {playerId:player.id,session};
}

async function recordLoginEvent(c:C,event:{
  shopId:string;operationId:string;playerId:string|null;
  userId:string;cardId:string;machineId:string;ip:string;
  lat:number|null;lng:number|null;accuracy:number|null;result:string;
  responseCode:number|null;errorMessage:string|null;occurredAt:string;
}){
  await c.env.DB.prepare(
    `INSERT INTO shop_events
      (shop_id,id,device_id,capability,kind,name,operation_id,parent_operation_id,origin,player_id,staff_id,payload_json,occurred_at,via)
      VALUES (?,?,?,'aime','signal','machine.login',?,NULL,'player',?,NULL,?,?,'page')`,
  ).bind(
    event.shopId,
    crypto.randomUUID(),
    event.machineId,
    event.operationId,
    event.playerId,
    JSON.stringify({
      userId: event.userId,
      cardId: event.cardId,
      ip: event.ip,
      lat: event.lat,
      lng: event.lng,
      accuracy: event.accuracy,
      distanceMeters: null,
      riskResult: "ok",
      result: event.result,
      responseCode: event.responseCode,
      errorMessage: event.errorMessage,
    }),
    event.occurredAt,
  ).run();
}

async function handleLogin(c:C,routePublicId?:string) {
  const user=requireUser(c);
  const body=machineLoginSchema.parse(await c.req.json());
  const machine=await resolveResourceTicket(c,body.ticket,routePublicId);
  const ip=clientIp(c.req.raw);
  const card=await c.env.DB.prepare(
    "SELECT id,access_code,card_type FROM cards WHERE id=? AND user_id=? AND disabled_at IS NULL",
  ).bind(body.cardId,user.id).first<{id:string;access_code:string;card_type:string}>();
  if(!card)jsonError(404,"卡片不可用或已失效","CARD_NOT_FOUND");

  await assertNotBanned(c,[["user",user.id],["ip",ip],["card",card.id],["machine",machine.id]]);
  // Match the old Worker contract: never silently bypass distributed login throttling.
  if(!c.env.RATE_LIMIT_5||!c.env.RATE_LIMIT_20||!c.env.RATE_LIMIT_30)
    jsonError(503,"限流服务尚未配置","RATE_LIMIT_UNAVAILABLE");
  await enforceRateLimits(c,loginRateLimitRules(c,{userId:user.id,machineId:machine.id}));

  const shop=await getShopForMachine(c,machine.shop_public_id);
  await checkResourceLocation({ db: c.env.DB, shop, action: "machine", deviceId: machine.id, location: body });
  const billed=await requireResourcePlan(c,shop,machine.id);
  const playerId=billed?.playerId??null;
  const device=await loadResource(c.env.DB,shop.id,machine.id);
  if(!device||!can(device,"aime.scan"))jsonError(409,"这里不支持此操作","DEVICE_ACTION_UNSUPPORTED");
  // A door on the same device means the shop gates entry even when it is free.
  if(!billed&&device.capabilities.has("door"))await requireShopPlayer(c,shop);
  const runtime={db:c.env.DB,env:c.env,shopId:shop.id};
  // Only an explicit "off" blocks: an unreadable switch must not lock players out.
  if(device.capabilities.has("power")&&await readPower(runtime,device)==="off")
    jsonError(409,"请先开机","DEVICE_POWER_OFF");
  const swipe=async()=>{
  const operationId=crypto.randomUUID(),now=nowIso();
  await c.env.DB.prepare(
    "INSERT INTO player_operations (shop_id,user_id,id,kind,status,created_at,device_id) VALUES (?,?,?,'aime.scan','pending',?,?)",
  ).bind(shop.id,user.id,operationId,now,machine.id).run();
  const bus=createRuntimeBus({...runtime,via:{channel:"page",resourceId:null}});
  const actor=playerId?{type:"player" as const,playerId}:{type:"staff" as const,staffId:`user:${user.id}`};
  // Swiping a card through a shop's page binds it to the player there, so the
  // shop's readers know whose card it is. A shop without billing knows the
  // player only once they have one here.
  const cardPlayerId=playerId??await accountPlayerId(c.env.DB,shop.id,user.id);
  // The card number reaches the machine only; the log keeps the card id. A
  // direct-connect machine reports when the game took the card, which this
  // waits for; through a relay all we learn is that it was sent.
  const scan=await bus.perform({
    device,action:"aime.scan",actor,operationId,wait:true,
    payload:{cardId:card.id},transient:{accessCode:card.access_code},
    ...(!playerId&&cardPlayerId?{forPlayerId:cardPlayerId}:{}),
  });
  if(scan.operation.status==="succeeded"&&cardPlayerId&&c.env.URL_ENCRYPTION_KEY) {
    // The shop learning whose card this is, not the player adding one: recorded, not announced.
    await createCardStore(c.env,shop.id)
      .bind({playerId:cardPlayerId,card:{type:card.card_type,accessCode:card.access_code},source:"scan"})
      .catch(error=>log.error(`could not bind the scanned ${card.card_type} card to player ${cardPlayerId}`, { shopId: shop.id, playerId: cardPlayerId, cardType: card.card_type, error }));
  }
  const sent=scan.operation.status==="succeeded";
  const status=sent?"completed":scan.operation.status==="pending"?"unknown":"failed";
  const cardResult:CardOutcome|undefined=!sent?undefined:scan.awaited===undefined?"sent":scan.awaited?"read":"not_read";
  await recordLoginEvent(c,{
    shopId:shop.id,operationId,playerId:cardPlayerId,
    userId:user.id,cardId:card.id,machineId:machine.id,ip,
    lat:body.lat??null,lng:body.lng??null,accuracy:body.accuracy??null,
    result:sent?"sent":"failed",responseCode:scan.httpStatus,errorMessage:scan.operation.failure,
    occurredAt:nowIso(),
  });
  const response:{operationId:string;status:string;card?:CardOutcome}={operationId,status,...(cardResult?{card:cardResult}:{})};
  await c.env.DB.prepare(
    "UPDATE player_operations SET status=?,result_json=? WHERE shop_id=? AND user_id=? AND id=?",
  ).bind(status,JSON.stringify(response),shop.id,user.id,operationId).run();
  if(!sent)jsonError(502,
    status==="unknown"?"设备离线或连接地址不正确，请联系店员":"设备连接失败，请联系店员检查配置",
    "DEVICE_UNAVAILABLE",response);
  // What the card row shows. A coin after the card, if any, follows the game
  // taking it (the relay's card report), not this answer.
  const locale=requestLocale(c.req.header("accept-language"));
  const notices=cardResult?[notice({not_read:"CARD_NOT_READ",read:"CARD_SENT",sent:"CARD_SENT"}[cardResult],locale)]:[];
  return c.json({ok:true,...response,notices});
  };
  return body.operationId
    ?runPlayerOperation(c,shop.id,`swipe/${machine.id}`,{operationId:body.operationId,cardId:body.cardId,ticket:body.ticket},swipe)
    :swipe();
}

machineLoginRouter.post("/login",c=>handleLogin(c));
machineLoginRouter.post("/:publicId/login",c=>handleLogin(c,c.req.param("publicId")));

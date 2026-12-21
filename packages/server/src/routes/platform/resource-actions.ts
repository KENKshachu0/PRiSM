import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { jsonError, clientIp } from "../../http.js";
import { requireUser } from "../../middleware/auth.js";
import { checkResourceLocation } from "../../middleware/geo.js";
import { enforceRateLimits } from "../../middleware/rate-limit.js";
import { requestOrigin, shopServices } from "../../middleware/tenant.js";
import { runPlayerOperation } from "../shops/player-operation.js";
import { assertNotBanned, getShopForMachine as getBillingShop, requireShopPlayer, requireResourcePlan } from "./machine-login.js";
import type { ScannedResource as ScannedResource } from "./resource-ticket.js";
import type { AppBindings } from "../../bindings.js";
import { can, keysConfigOf, loadResource } from "../../resources/resource.js";
import { actionSpec, type ActionName, type ResourceButton } from "../../resources/capabilities/catalog.js";
import { createRuntimeBus } from "../../resources/capabilities/runtime.js";
import { readClimate, readPower, type ClimateState } from "../../resources/capabilities/device-state.js";
import { createCardStore } from "../../resources/cards.js";
import { notice, requestLocale } from "../../notices.js";
import { claimCoin } from "../../resources/capabilities/cabinet.js";
import { logger } from "../../log.js";
import { programNameSchema } from "../../hardware/node-protocol.js";
import { activePlayerId, playerLauncherOf, readGames } from "../../resources/games.js";
import { accountPlayerId } from "../../resources/account-profiles.js";

const log = logger("devices");

type C = Context<AppBindings, any, any>;

export const actionSchema=z.object({
  ticket:z.string().min(1),
  operationId:z.string().uuid(),
  action:z.enum([
    "power.on","power.off","power.keep","aime.scan","coin","key.press",
    "door.open","door.unlock","door.lock","door.passage_mode",
    "climate.on","climate.off","climate.set_mode","climate.set_temperature","climate.set_fan_mode",
    "table.join","table.leave","table.seat","table.unseat",
    "game.switch","game.text","game.key",
  ]),
  /** The game picked to start (`game.switch`). */
  game: programNameSchema.optional(),
  /** The program the player's page showed as running; empty when nothing was. */
  program: z.string().max(64).optional(),
  /** What to type into the running game (`game.text`). */
  text: z.string().min(1).max(100).optional(),
  gameKey: z.enum(["enter","escape"]).optional(),
  /** Staff act on behalf of a chosen player for table seats, or send a raw card. */
  playerId:z.string().min(1).optional(),
  /** A card number staff typed in: 20 digits, sent to the machine as-is. */
  cardNumber:z.string().regex(/^\d{20}$/).optional(),
  /** Which of the cabinet's named keys staff press with `key.press`. A coin always uses the cabinet's own way. */
  keyId:z.string().min(1).max(40).optional(),
  /** Climate settings. Which values an entity accepts is its own; Home Assistant rejects the rest. */
  mode:z.string().regex(/^[a-z_]{1,32}$/).optional(),
  temperature:z.number().finite().min(-20).max(60).optional(),
  fanMode:z.string().trim().min(1).max(40).optional(),
  /** Door passage mode settings (`door.passage_mode`, staff only). */
  passageMode:z.object({
    enabled:z.boolean(),
    isAllDay:z.boolean().default(true),
    startMinutes:z.number().int().min(0).max(1439).nullable().optional(),
    endMinutes:z.number().int().min(0).max(1439).nullable().optional(),
    weekDays:z.array(z.number().int().min(1).max(7)).max(7).optional(),
  }).optional(),
  consent:z.boolean().optional(),
  expectedRevision:z.string().optional(),
  location:z.unknown().optional(),
});

/**
 * Power state for a device page: "unmanaged" when it has no power binding. A
 * watched connection answers from the stored fact; otherwise Home Assistant is
 * asked now. Neither writes anything.
 */
export async function resourcePowerState(
  c: C,
  machine: ScannedResource,
): Promise<"on" | "off" | "unknown" | "unmanaged"> {
  const device = await loadResource(c.env.DB, machine.shop_id, machine.id);
  if (!device?.capabilities.has("power")) return "unmanaged";
  const power = await readPower({ db: c.env.DB, env: c.env, shopId: machine.shop_id }, device).catch(() => null);
  return power ?? "unknown";
}

/** Climate state for a device page; null when it has no climate binding or the state is unknown. */
export async function resourceClimateState(c: C, machine: ScannedResource): Promise<ClimateState | null> {
  const device = await loadResource(c.env.DB, machine.shop_id, machine.id);
  if (!device?.capabilities.has("climate")) return null;
  return readClimate({ db: c.env.DB, env: c.env, shopId: machine.shop_id }, device).catch(() => null);
}

/** The setting a climate action changes, checked before anything is recorded. */
function climatePayload(body: z.infer<typeof actionSchema>): Record<string, unknown> {
  if (body.action === "climate.set_mode") {
    if (!body.mode) jsonError(400, "请选择空调模式", "CLIMATE_MODE_REQUIRED");
    return { mode: body.mode };
  }
  if (body.action === "climate.set_temperature") {
    if (body.temperature === undefined) jsonError(400, "请设置温度", "CLIMATE_TEMPERATURE_REQUIRED");
    return { temperature: body.temperature };
  }
  if (body.action === "climate.set_fan_mode") {
    if (!body.fanMode) jsonError(400, "请选择风速", "CLIMATE_FAN_MODE_REQUIRED");
    return { fanMode: body.fanMode };
  }
  return {};
}

/** A player's game actions, and the launcher command each is carried out by. */
const GAME_ACTIONS = { "game.switch": "host.switch", "game.text": "host.text", "game.key": "host.key" } as const;
type GameAction = keyof typeof GAME_ACTIONS;
const isGameAction = (action: string): action is GameAction => action in GAME_ACTIONS;

/** The device action a request asks for. */
const deviceActionOf = (action: string) => (isGameAction(action) ? GAME_ACTIONS[action] : action) as ActionName;

const VK = { enter: 13, escape: 27 } as const;

/**
 * What a player's game action sends to the launcher, refused unless it still
 * holds now: the page may be stale. Starting a game takes the right to start it;
 * playing the running one takes only that the game offers the control.
 */
async function gameCommand(
  c: C,
  device: NonNullable<Awaited<ReturnType<typeof loadResource>>>,
  playerId: string | null,
  body: z.infer<typeof actionSchema>,
): Promise<{ payload: Record<string, unknown>; transient?: Record<string, unknown> }> {
  const launcher = playerLauncherOf(device);
  if (!launcher) jsonError(409, "这里不支持此操作", "DEVICE_ACTION_UNSUPPORTED");
  if (device.capabilities.has("power") && (await readPower({ db: c.env.DB, env: c.env, shopId: device.shopId }, device)) === "off")
    jsonError(409, "请先开机", "DEVICE_POWER_OFF");
  const games = await readGames({ db: c.env.DB, env: c.env, shopId: device.shopId, device, host: launcher, playerId });
  if (!games.ready) jsonError(409, "启动器现在无法操作", "GAME_CONTROL_UNAVAILABLE");
  if (body.program !== (games.program ?? "")) jsonError(409, "机台上的游戏已经变了", "GAME_CHANGED");
  if (body.action === "game.switch") {
    if (!games.others.some((game) => game.name === body.game)) jsonError(409, "现在无法启动这个游戏", "GAME_NOT_AVAILABLE");
    return { payload: { name: body.game } };
  }
  if (games.running?.controls !== "text") jsonError(409, "当前游戏不支持文字输入", "GAME_CONTROL_UNAVAILABLE");
  if (body.action === "game.key") {
    if (!body.gameKey) jsonError(400, "请选择按键", "INVALID_REQUEST");
    return { payload: { key: VK[body.gameKey], count: 1 } };
  }
  const text = body.text?.trim() ? body.text : null;
  if (!text) jsonError(400, "请输入文字", "INVALID_REQUEST");
  // What a player types reaches the machine and is not kept.
  return { payload: { length: text.length }, transient: { text } };
}

/** Refusals that are a question to the player or a guard against repeats, not someone being turned away. */
const NOT_A_REFUSAL = new Set(["CHECKIN_CONSENT_REQUIRED", "OPERATION_CONFLICT", "OPERATION_PENDING", "RATE_LIMITED", "DEVICE_UNAVAILABLE"]);

/**
 * A device action from a scanned page or the merchant board. A request that is
 * turned away (not entered, the cabinet full, switched off) is recorded as an
 * event of the resource, saying who tried and why; what the caller is answered
 * is unchanged.
 */
export async function executeResourceAction(
  c: C,
  machine: ScannedResource,
  body: z.infer<typeof actionSchema>,
  staff = false,
) {
  const user = requireUser(c);
  const seen: { playerId?: string } = {};
  const refused = async (status: number, read: () => Promise<unknown>) => {
    if (status !== 403 && status !== 409 && status !== 429) return;
    const error = ((await read().catch(() => null)) as { error?: { code?: unknown; message?: unknown } } | null)?.error;
    const code = typeof error?.code === "string" ? error.code : null;
    if (!code || NOT_A_REFUSAL.has(code)) return;
    const playerId = staff
      ? null
      : (seen.playerId ?? await accountPlayerId(c.env.DB, machine.shop_id, user.id).catch(() => null));
    await createRuntimeBus({
      db: c.env.DB, env: c.env, shopId: machine.shop_id,
      via: { channel: staff ? "merchant" : "page", resourceId: null },
    }).refuse({
      device: { id: machine.id },
      action: deviceActionOf(body.action),
      actor: staff
        ? { type: "staff", staffId: `user:${user.id}` }
        : playerId
          ? { type: "player", playerId }
          : { type: "system" },
      code,
      ...(typeof error?.message === "string" && error.message ? { message: error.message } : {}),
    }).catch((failure) => log.error(`could not record that ${body.action} on ${machine.id} was refused (${code})`, { shopId: machine.shop_id, deviceId: machine.id, action: body.action, code, error: failure }));
  };
  try {
    const response = await performResourceAction(c, machine, body, staff, seen);
    if (!response.ok) await refused(response.status, () => response.clone().json());
    return response;
  } catch (error) {
    if (!(error instanceof HTTPException)) throw error;
    // The error's body can be read once, so what is thrown on carries the copy this did not read.
    const answer = error.getResponse();
    await refused(error.status, () => answer.clone().json());
    throw new HTTPException(error.status, { res: answer, message: error.message });
  }
}

async function performResourceAction(
  c: C,
  machine: ScannedResource,
  body: z.infer<typeof actionSchema>,
  staff: boolean,
  seen: { playerId?: string },
): Promise<Response> {
  const user = requireUser(c);
  const shop = await getBillingShop(c, machine.shop_public_id);
  await assertNotBanned(c, [
    ["user", user.id],
    ["ip", clientIp(c.req.raw)],
    ["machine", machine.id],
  ]);
  const action = deviceActionOf(body.action);
  const game = isGameAction(body.action);
  // Staff control the launcher through its own commands.
  if (game && staff) jsonError(400, "请用启动器操作", "DEVICE_ACTION_UNSUPPORTED");
  const device = await loadResource(c.env.DB, shop.id, machine.id);
  if (!device || !can(device, action))
    jsonError(409, "这里不支持此操作", "DEVICE_ACTION_UNSUPPORTED");
  // The launcher's commands are staff's. A player's game action carries one out only
  // after its own checks (`gameCommand`), with parameters the platform builds.
  if (!staff && !game && actionSpec(action)?.staffOnly)
    jsonError(403, "此操作需要店员权限", "FORBIDDEN");
  const isDoor =
    action === "door.open" ||
    action === "door.unlock" ||
    action === "door.lock" ||
    action === "door.passage_mode";
  const isClimate = action.startsWith("climate.");
  const climate = isClimate ? climatePayload(body) : {};
  const passagePayload =
    action === "door.passage_mode"
      ? (() => {
          if (!body.passageMode) jsonError(400, "请填写常开模式配置", "PASSAGE_MODE_REQUIRED");
          return {
            enabled: body.passageMode.enabled,
            isAllDay: body.passageMode.isAllDay,
            startMinutes: body.passageMode.isAllDay ? null : (body.passageMode.startMinutes ?? 0),
            endMinutes: body.passageMode.isAllDay ? null : (body.passageMode.endMinutes ?? 1439),
            weekDays: body.passageMode.weekDays?.length
              ? body.passageMode.weekDays
              : [1, 2, 3, 4, 5, 6, 7],
          };
        })()
      : {};
  if (!staff)
    await checkResourceLocation({
      db: c.env.DB,
      shop,
      action: isDoor ? "checkin" : "machine",
      deviceId: machine.id,
      location: body.location,
    });
  const billed = staff || isDoor ? null : await requireResourcePlan(c, shop, machine.id);
  const player = staff
    ? null
    : isDoor
      ? await requireShopPlayer(c, shop)
      : billed
        ? { id: billed.playerId }
        : device.capabilities.has("door")
          ? await requireShopPlayer(c, shop)
          : null;
  // Where nothing bills, a game action is still the shop's player's, whose groups decide what they may start.
  const gamePlayerId = game ? player?.id ?? await activePlayerId(c.env.DB, shop.id, user.id) : null;
  if (action === "coin") {
    // Only an explicit "off" blocks: an unreadable switch must not lock players out.
    if (device.capabilities.has("power") && (await readPower({ db: c.env.DB, env: c.env, shopId: shop.id }, device)) === "off")
      jsonError(409, "请先开机", "DEVICE_POWER_OFF");
  }
  const actingPlayerId = staff
    ? null
    : (player?.id ?? gamePlayerId ?? await accountPlayerId(c.env.DB, shop.id, user.id));
  if (actingPlayerId) seen.playerId = actingPlayerId;
  // Opening a door may start its plan: that is an entry made here, on this page or board.
  const deps = shopServices(c, shop, requestOrigin(c, staff ? "merchant" : "page"));
  // A card scan sends a card to the machine. Staff either type the 20-digit
  // card number or name a player whose bound card is used. The number is
  // handed to the runner only; it is never stored.
  let accessCode: string | null = null;
  if (staff && action === "aime.scan") {
    if (body.cardNumber) {
      accessCode = body.cardNumber;
    } else if (body.playerId) {
      // The player's most recently used card at this shop, decrypted for the
      // machine only.
      accessCode = await createCardStore(c.env, shop.id).latestOf(body.playerId);
      if (!accessCode)
        jsonError(409, "该玩家没有绑定的卡片", "SCAN_IDENTITY_NOT_BOUND_TO_PLAYER");
    } else {
      jsonError(400, "请输入卡号或选择玩家", "CARD_REQUIRED");
    }
  }
  // Staff may press any named button on the cabinet (`key.press`), which is not a coin.
  // A coin is always the cabinet's own coin, so its button is never the caller's.
  let pressed: ResourceButton | null = null;
  if (action === "key.press") {
    if (!staff) jsonError(403, "只有店员可以按键", "FORBIDDEN");
    pressed = keysConfigOf(device)?.buttons.find((btn) => btn.id === body.keyId) ?? null;
    if (!pressed) jsonError(404, "没有这个按键", "KEY_NOT_FOUND");
  }
  return runPlayerOperation(
    c,
    shop.id,
    `${staff ? "staff-device" : "device"}/${machine.id}/${body.action}`,
    body,
    async () => {
      if (!c.env.RATE_LIMIT_10) jsonError(503, "限流服务尚未配置", "RATE_LIMIT_UNAVAILABLE");
      await enforceRateLimits(c, [
        {
          key: `device:${machine.id}:${user.id}`,
          limit: 10,
          windowSeconds: 60,
        },
      ]);
      if (action === "coin") {
        // The cooldown keeps players from coining in a burst; staff coin on purpose. The limit holds for both.
        const claim = await claimCoin(c.env.DB, shop.id, device, body.operationId, { cooldown: !staff });
        if (claim === "full") jsonError(409, "达到机台投币上限", "COIN_CABINET_FULL");
        if (claim === "cooldown") jsonError(429, "请稍后再投币", "COIN_COOLDOWN");
      }
      // Opening a door starts the door's plan when the player agreed to it, as
      // scanning any other resource and confirming does.
      if (!staff && isDoor &&
          !(await deps.resourceBilling.admits({ resourceId: machine.id, playerId: player!.id }))) {
        if (!body.consent)
          jsonError(409, "请确认计费规则", "CHECKIN_CONSENT_REQUIRED");
        await deps.resourceBilling.activate({
          resourceId: machine.id,
          playerId: player!.id,
          expectedRevision: body.expectedRevision,
        });
      }
      const command = isGameAction(body.action) ? await gameCommand(c, device, gamePlayerId, body) : null;
      await c.env.DB.prepare(
        "UPDATE player_operations SET device_id=? WHERE shop_id=? AND user_id=? AND id=?",
      )
        .bind(machine.id, shop.id, user.id, body.operationId)
        .run();

      const bus = createRuntimeBus({ db: c.env.DB, env: c.env, shopId: shop.id, via: { channel: staff ? "merchant" : "page", resourceId: null } });
      const done = await bus.perform({
        device,
        action,
        actor: staff
          ? { type: "staff", staffId: `user:${user.id}` }
          : actingPlayerId
            ? { type: "player", playerId: actingPlayerId }
            : { type: "system" },
        operationId: body.operationId,
        // Which button staff pressed is kept with the event; a card number is not.
        payload: {
          holder: actingPlayerId ?? user.id,
          ...command?.payload,
          ...climate,
          ...passagePayload,
          ...(pressed
            ? pressed.mode === "keyboard"
              ? { key: pressed.key, keyId: pressed.id, keyName: pressed.name, keyMode: "keyboard" }
              : { keyId: pressed.id, keyName: pressed.name, keyMode: "gpio", nodeId: pressed.nodeId, pin: pressed.pin }
            : {}),
        },
        // Staff swiping or coining for a named player act for them.
        ...(staff && body.playerId ? { forPlayerId: body.playerId } : {}),
        ...(accessCode ? { transient: { accessCode } } : {}),
        ...(command?.transient ? { transient: command.transient } : {}),
      });
      if (done.operation.status !== "succeeded") {
        const message = !staff
          ? (isDoor ? "获取开门密码失败，请联系店员" : "设备连接失败，请联系店员检查设备或配置")
          : (done.operation.failure || (isDoor ? "门锁操作失败，请检查门锁或网关状态" : "设备连接失败，请联系店员检查设备或配置"));
        return c.json(
          {
            error: {
              code: "DEVICE_UNAVAILABLE",
              message,
              details: { operationId: body.operationId },
            },
          },
          502,
        );
      }
      // A power or climate action answers with what the device shows now, read back by the bus;
      // the page shows it without knowing where it came from. The player's bill on their phone
      // and the idle rule follow from the request's own events (`events/subscribers.ts`).
      // A coin leaves no state to show, so the player is told it went in.
      const told = action === "coin" ? "COIN_SENT" : body.action === "game.switch" ? "GAME_SWITCHING" : body.action === "game.text" ? "GAME_TEXT_SENT" : null;
      const notices = told ? [notice(told, requestLocale(c.req.header("accept-language")))] : undefined;
      return c.json({ operationId: body.operationId, ...done.result, ...(done.device ? { device: done.device } : {}), ...(notices ? { notices } : {}) });
    },
  );
}

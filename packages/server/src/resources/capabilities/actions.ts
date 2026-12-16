/**
 * Device actions requested by the Bot, by staff, and by players through the
 * integration API. Implements the `DeviceActionService` port those callers
 * already depend on, but resolves devices through the capability catalog and
 * performs every action on the device bus.
 *
 * The response stays in the old `DeviceCommand` shape: the Bot reads
 * `status`, `executorKind` and `payload.executorFailure` / `deviceLabel` /
 * `temporaryPassword`, and the staff view serializers are frozen by CI.
 */
import type { D1DatabaseLike } from "@prism/adapter-d1";
import type { DeviceActionService, RequestDeviceActionInput } from "@prism/application";
import {
  operatedWithin,
  operationToLegacyCommand,
  PrismDomainError,
  type DeviceCommand,
  type DeviceEventActor,
  type DeviceEventRepository,
  type PlayerIdentityRepository,
  type SessionRepository,
} from "@prism/core";
import type { Env } from "../../bindings.js";
import { actionSpec, capabilityForAction, isActionName, type ActionName } from "./catalog.js";
import { can, loadResources, matchesRef, type Resource } from "../resource.js";
import { createCardStore } from "../cards.js";
import { createRuntimeBus } from "./runtime.js";
import { coinGate } from "./cabinet.js";
import { currentOrigin } from "../../events/event-origin.js";
import { logger } from "../../log.js";

const log = logger("devices");

export type DeviceActionDependencies = {
  db: D1DatabaseLike;
  env: Env;
  shopId: string;
  sessions: SessionRepository;
  /**
   * Whether a player may use a resource now: it is free, or its plan runs for
   * them. Without it, any running session admits the player.
   */
  resourceAdmits?(input: { resourceId: string; playerId: string }): Promise<boolean>;
  deviceEvents: DeviceEventRepository;
  playerIdentities: PlayerIdentityRepository;
  coinCooldownMs: () => Promise<number>;
  now: () => Date;
  id: () => string;
  fetcher?: typeof fetch;
};

function actorOf(input: RequestDeviceActionInput): DeviceEventActor {
  return input.actor.type === "player"
    ? { type: "player", playerId: input.actor.playerId }
    : { type: "staff", staffId: input.actor.staffId };
}

type Target = { device: Resource; action: ActionName };

/**
 * Find the devices a reference names. `all` is only valid for power, and
 * switches air conditioners along with machine power: turning a whole shop
 * off should leave nothing running.
 */
function resolveTargets(devices: Resource[], input: RequestDeviceActionInput, action: ActionName): Target[] {
  const target = input.target as { kind: string; ref?: string; id?: string };
  if (target.ref?.trim().toLowerCase() === "all") {
    if (action !== "power.on" && action !== "power.off") {
      throw new PrismDomainError("All-device targets only support power actions.", "DEVICE_ACTION_TARGET_MISMATCH");
    }
    const climateAction: ActionName = action === "power.on" ? "climate.on" : "climate.off";
    const all = devices.filter((device) => device.enabled).flatMap((device) => [
      ...(can(device, action) ? [{ device, action }] : []),
      ...(can(device, climateAction) ? [{ device, action: climateAction }] : []),
    ]);
    if (!all.length) throw new PrismDomainError("Device was not found.", "DEVICE_NOT_FOUND");
    return all;
  }
  const ref = target.ref ?? target.id ?? "";
  if (!ref.trim()) throw new PrismDomainError("Device reference is required.", "DEVICE_REFERENCE_REQUIRED");
  const matched = devices.filter((device) => matchesRef(device, ref));
  if (matched.length > 1) throw new PrismDomainError("Device reference is ambiguous.", "DEVICE_REFERENCE_AMBIGUOUS");
  const device = matched[0];
  if (!device) throw new PrismDomainError("Device was not found.", "DEVICE_NOT_FOUND");
  if (!device.enabled) throw new PrismDomainError("Device is disabled.", "DEVICE_DISABLED");
  if (!can(device, action)) {
    throw new PrismDomainError("Device does not support this action.", "DEVICE_ACTION_UNSUPPORTED");
  }
  return [{ device, action }];
}

/**
 * The card to swipe for a player: the one named when it is theirs at this
 * shop, otherwise the one they used last, decrypted for the machine only.
 */
async function scanAccessCode(deps: DeviceActionDependencies, playerId: string, payload: Record<string, unknown> | undefined): Promise<string> {
  const cards = createCardStore(deps.env, deps.shopId);
  const named = typeof payload?.subject === "string" ? payload.subject.trim() : "";
  const accessCode = named
    ? (await cards.playerOf(named)) === playerId ? named : null
    : await cards.latestOf(playerId);
  if (!accessCode) {
    throw new PrismDomainError("Scan identity is not bound to the player.", "SCAN_IDENTITY_NOT_BOUND_TO_PLAYER");
  }
  return accessCode;
}

export function createDeviceActionService(deps: DeviceActionDependencies): DeviceActionService {
  return {
    async requestDeviceAction(input): Promise<DeviceCommand> {
      if (!isActionName(input.type)) {
        throw new PrismDomainError("Unsupported device action.", "DEVICE_ACTION_UNSUPPORTED");
      }
      const action = input.type;
      const spec = actionSpec(action)!;
      const actor = actorOf(input);
      const playerId = actor.type === "player" ? actor.playerId : null;

      const origin = currentOrigin();
      const bus = createRuntimeBus({
        db: deps.db,
        env: deps.env,
        shopId: deps.shopId,
        fetcher: deps.fetcher,
        now: deps.now,
        id: deps.id,
        // A caller that does not say came through the HTTP API with a token.
        via: input.via ?? origin.via ?? { channel: "api", resourceId: null },
        ...(origin.hub ? { hub: origin.hub } : {}),
        ...(origin.botChannel !== undefined ? { botChannel: origin.botChannel } : {}),
        ...(origin.botChannelName !== undefined ? { botChannelName: origin.botChannelName } : {}),
        ...(origin.defer ? { defer: origin.defer } : {}),
      });
      // The one device the request named, once it is known: a refusal is its event.
      let named: Resource | null = null;
      try {
        return await request();
      } catch (error) {
        if (error instanceof PrismDomainError) {
          await bus.refuse({ device: named, action, actor, code: error.code })
            .catch((failure) => log.error(`could not record that ${action} on ${named?.id ?? "a device"} was refused (${error.code})`, { shopId: deps.shopId, deviceId: named?.id ?? null, action, code: error.code, playerId, error: failure }));
        }
        throw error;
      }

      async function request(): Promise<DeviceCommand> {
        const devices = await loadResources(deps.db, deps.shopId, deps.env.URL_ENCRYPTION_KEY);
        const targets = resolveTargets(devices, input, action);
        if (targets.length === 1) named = targets[0]!.device;

        if (playerId && spec.requiresBilling) {
          const running = deps.resourceAdmits
            ? (await Promise.all(targets.map((target) => deps.resourceAdmits!({ resourceId: target.device.id, playerId })))).every(Boolean)
            : (await deps.sessions.findActiveByPlayerId(playerId)).some((session) => session.status === "active");
          if (!running) {
            throw new PrismDomainError(
              "Player device command requires the device's pricing plan to be running.",
              "DEVICE_COMMAND_REQUIRES_ACTIVE_SESSION",
            );
          }
        }

        // A cabinet that reports its books, with a coin limit, is judged by them;
        // otherwise a player's coins keep the shop's cooldown.
        let judged = false;
        if (playerId && action === "coin") {
          for (const target of targets) {
            const gate = await coinGate(deps.db, deps.shopId, target.device, deps.id(), deps.now());
            if (gate === "full") throw new PrismDomainError("The cabinet already holds its coin limit.", "COIN_CABINET_FULL");
            if (gate === "settling") throw new PrismDomainError("Coin command cooldown is active.", "COIN_COMMAND_COOLDOWN_ACTIVE");
            judged ||= gate === "ok";
          }
        }
        if (playerId && action === "coin" && !judged) {
          const cooldown = await deps.coinCooldownMs();
          const now = deps.now();
          const recent = (await deps.deviceEvents.listOperationsByPlayer(playerId)).filter(
            (operation) => operation.action === "coin",
          );
          if (cooldown > 0 && operatedWithin(
            recent.map((operation) => ({ ...operation, countsAsPlay: true })),
            playerId,
            new Date(now.getTime() - cooldown),
            now,
          )) {
            throw new PrismDomainError("Coin command cooldown is active.", "COIN_COMMAND_COOLDOWN_ACTIVE");
          }
        }

        // The player's card is decrypted at the last moment and handed to the
        // runner only; it is never stored.
        const accessCode = action === "aime.scan" && playerId
          ? await scanAccessCode(deps, playerId, input.payload)
          : action === "aime.scan" && typeof input.payload?.subject === "string"
            ? input.payload.subject
            : null;
        const { subject: _subject, provider: _provider, ...payload } = input.payload ?? {};

        const all = targets.length > 1;
        const parentId = all ? deps.id() : undefined;
        const outcomes = [];
        const switched = new Set<string>();
        for (const { device, action: targetAction } of targets) {
          // Keep authorization above for every resource, but switch each shared actuator once.
          if (["power.on", "power.off", "climate.on", "climate.off"].includes(targetAction)) {
            const config = device.capabilities.get(targetAction.startsWith("power.") ? "power" : "climate")?.config;
            if (typeof config?.connectionId === "string" && typeof config.entityId === "string") {
              const key = JSON.stringify([targetAction, config.connectionId, config.entityId]);
              if (switched.has(key)) continue;
              switched.add(key);
            }
          }
          outcomes.push(
            await bus.perform({
              device,
              action: targetAction,
              actor,
              parentOperationId: parentId,
              payload: { ...payload, deviceLabel: device.name },
              transient: accessCode ? { accessCode } : undefined,
            }),
          );
        }

        const first = outcomes[0]!;
        const failures = outcomes.filter((outcome) => outcome.operation.status === "failed");
        const command = operationToLegacyCommand({
          ...first.operation,
          ...(all
            ? {
                id: parentId!,
                action,
                deviceId: null,
                status: failures.length ? "failed" : outcomes.some((o) => o.operation.status === "pending") ? "pending" : "succeeded",
                failure: failures.length
                  ? `操作失败：${failures.map((outcome) => String(outcome.operation.payload.deviceLabel)).join("、")}`
                  : null,
                payload: { deviceLabel: "所有设备" },
              }
            : {}),
        });
        const capability = capabilityForAction(action)!;
        return {
          ...command,
          executorKind: capability.legacyExecutor,
          targetKind: capability.legacyTargetKind,
          payload: { ...(command.payload ?? {}), ...(all ? {} : first.result) },
        };
      }
    },
  };
}

/** The shop's coin cooldown, shared by the QR page, card swipes and the Bot. */
export async function coinCooldownMs(db: D1DatabaseLike, shopId: string): Promise<number> {
  const row = await db
    .prepare("SELECT json_extract(value_json,'$.coinCooldownMs') AS cooldown FROM app_settings WHERE shop_id=? AND key='venue.operations'")
    .bind(shopId)
    .first<{ cooldown: number | null }>();
  const value = row?.cooldown;
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 60_000;
}

/**
 * Who occupies the shop's resources, now and before.
 *
 * Event-driven capabilities (a cabinet's IO) report observations through
 * `observe`; the rules in `rules.ts` turn them into stays. Capabilities that
 * hold their occupants themselves (a table's seats) are read as they
 * are, and their stays are mirrored into the same history by `syncHeld`.
 *
 * Every stay is a row of `resource_occupancies`; an open row whose
 * `expires_at` has passed ended then, by timeout, and is closed lazily. A stay
 * starting or ending is an event, whose `occupancy` effect writes the row.
 * Keeping a stay alive is read off the signals that see the player and is not
 * recorded.
 */
import type { D1DatabaseLike } from "@prism/adapter-d1";
import type { EventEffect, ShopEvent } from "@prism/core";
import type { Env } from "../../bindings.js";
import { shopRepositories } from "../../events/shop-repositories.js";
import type { CapabilityId } from "../capabilities/catalog.js";
import { heldProviders, occupancyProviderFor, type HeldOccupant } from "./providers.js";
import { planObservation, type OpenOccupancy } from "./rules.js";
import { resolveResourcePlanId, resourceGroupIdOf } from "../billing.js";
import { resolveShopPlayerDisplayNames } from "../player-names.js";
import { findBillableResource, findResourceGroup } from "../repository.js";
import { playerIdentityGroupIds } from "../identity-groups.js";

export type Occupant = {
  playerId: string;
  displayName: string | null;
  since: Date;
  lastSeenAt: Date;
  /** Null while its source ends it explicitly (a seat). */
  expiresAt: Date | null;
  /** Whether the player has a bill running at the shop; a seat can be held before one starts. */
  billing: boolean;
};

export type ResourceOccupancy = {
  resourceId: string;
  name: string;
  capacity: number;
  /** The capability that decides who is on it. */
  source: CapabilityId;
  occupants: Occupant[];
};

export type OccupancyHistoryEntry = {
  id: string;
  playerId: string;
  displayName: string | null;
  source: string;
  startedAt: Date;
  lastSeenAt: Date;
  /** Null while the stay is running. */
  endedAt: Date | null;
  endReason: "timeout" | "replaced" | "left" | "billing_ended" | null;
};

export type OccupancyEvent =
  | { kind: "action"; action: import("../capabilities/catalog.js").ActionName; playerId: string | null }
  | { kind: "signal"; name: string; payload: Record<string, unknown>; playerId: string | null };

type Row = {
  id: string;
  resource_id: string;
  player_id: string;
  source: string;
  started_at: string;
  last_seen_at: string;
  expires_at: string | null;
  ended_at: string | null;
  end_reason: string | null;
  session_ids_json: string;
  display_name?: string | null;
  billing?: number;
};

const toOpen = (row: Row): OpenOccupancy => ({
  id: row.id,
  playerId: row.player_id,
  startedAt: new Date(row.started_at),
  lastSeenAt: new Date(row.last_seen_at),
  expiresAt: row.expires_at ? new Date(row.expires_at) : null,
});

export function createOccupancy(deps: { db: D1DatabaseLike; env: Env; shopId: string; now?: () => Date }) {
  const { db, shopId } = deps;
  const now = deps.now ?? (() => new Date());

  /**
   * One stay starting or ending. Reads settle stays as they go, so two may find
   * the same one over: the event's id names the change, and the second is not
   * written.
   */
  async function record(event: Pick<ShopEvent, "id" | "name" | "playerId" | "resourceId" | "occurredAt" | "payload">,
    effect: Extract<EventEffect, { kind: "occupancy" }>) {
    const store = shopRepositories({ db, env: deps.env, shopId }).events;
    try {
      await store.commit({ ...event, capability: "occupancy" }, [effect]);
    } catch (error) {
      if (!await db.prepare("SELECT 1 FROM shop_events WHERE shop_id = ? AND id = ?").bind(shopId, event.id).first()) throw error;
    }
  }

  type EndReason = NonNullable<OccupancyHistoryEntry["endReason"]>;
  const ended = (stay: { id: string; resourceId: string; playerId: string; source: string }, reason: EndReason, at: Date) =>
    record({ id: `occupancy.ended:${stay.id}`, name: "occupancy.ended", playerId: stay.playerId, resourceId: stay.resourceId, occurredAt: at, payload: { reason } },
      { kind: "occupancy", resourceId: stay.resourceId, source: stay.source, at, close: [{ id: stay.id, reason: reason as never }] });

  /** Each resource's capacity, occupancy time and deciding capability. */
  async function settings(resourceId?: string) {
    const [machines, capabilities] = await Promise.all([
      db.prepare(
        `SELECT id, name, capacity, occupancy_minutes FROM machines
         WHERE shop_id = ? AND enabled = 1 ${resourceId ? "AND id = ?" : ""}`,
      ).bind(...(resourceId ? [shopId, resourceId] : [shopId])).all<{ id: string; name: string; capacity: number; occupancy_minutes: number }>(),
      db.prepare(
        `SELECT device_id, capability FROM device_capabilities WHERE shop_id = ? ${resourceId ? "AND device_id = ?" : ""}`,
      ).bind(...(resourceId ? [shopId, resourceId] : [shopId])).all<{ device_id: string; capability: CapabilityId }>(),
    ]);
    const capabilitiesOf = new Map<string, CapabilityId[]>();
    for (const row of capabilities.results) {
      capabilitiesOf.set(row.device_id, [...(capabilitiesOf.get(row.device_id) ?? []), row.capability]);
    }
    return machines.results.flatMap((machine) => {
      const provider = occupancyProviderFor(capabilitiesOf.get(machine.id) ?? []);
      if (!provider) return [];
      if (machine.capacity <= 0) return [];
      return [{ id: machine.id, name: machine.name, capacity: machine.capacity, minutes: machine.occupancy_minutes, provider }];
    });
  }

  /** Close stays whose time ran out, at the moment it did. */
  async function closeTimedOut(at: Date, resourceId?: string) {
    const over = (await db.prepare(
      `SELECT * FROM resource_occupancies
       WHERE shop_id = ? ${resourceId ? "AND resource_id = ?" : ""} AND ended_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?`,
    ).bind(...(resourceId ? [shopId, resourceId, at.toISOString()] : [shopId, at.toISOString()])).all<Row>()).results;
    for (const row of over)
      await ended({ id: row.id, resourceId: row.resource_id, playerId: row.player_id, source: row.source }, "timeout", new Date(row.expires_at!));
  }

  /**
   * Mirror held occupants (seats) into the stays: a new seat opens a stay; a
   * seat that is gone ends its stay when the sessions it depended on ended,
   * or now if they did not.
   */
  async function syncHeld(at = now()) {
    if (!heldProviders.length) return;
    const held: Array<HeldOccupant & { source: CapabilityId }> = [];
    for (const provider of heldProviders) {
      for (const occupant of await provider.held!(db, shopId)) held.push({ ...occupant, source: provider.capability });
    }
    const sources = heldProviders.map((provider) => provider.capability);
    const open = (await db.prepare(
      `SELECT * FROM resource_occupancies WHERE shop_id = ? AND ended_at IS NULL AND source IN (SELECT value FROM json_each(?))`,
    ).bind(shopId, JSON.stringify(sources)).all<Row>()).results;
    const key = (resourceId: string, playerId: string) => `${resourceId}\u0000${playerId}`;
    const heldKeys = new Set(held.map((occupant) => key(occupant.resourceId, occupant.playerId)));
    const openKeys = new Set(open.map((row) => key(row.resource_id, row.player_id)));
    for (const row of open.filter((row) => !heldKeys.has(key(row.resource_id, row.player_id)))) {
      // Over when the bill it hung on ended, or now if that is still running.
      const billed = await db.prepare(`SELECT MAX(ended_at) AS at FROM sessions WHERE shop_id = ? AND status = 'closed'
        AND id IN (SELECT value FROM json_each(?))`).bind(shopId, row.session_ids_json).first<{ at: string | null }>();
      await ended({ id: row.id, resourceId: row.resource_id, playerId: row.player_id, source: row.source },
        "billing_ended", billed?.at ? new Date(billed.at) : at);
    }
    for (const occupant of held.filter((occupant) => !openKeys.has(key(occupant.resourceId, occupant.playerId)))) {
      await record(
        // Sitting down is told by the seat's own event; this one is the stay it begins.
        { id: `occupancy.held:${occupant.resourceId}:${occupant.playerId}:${occupant.since.toISOString()}`, name: "occupancy.held",
          playerId: occupant.playerId, resourceId: occupant.resourceId, occurredAt: occupant.since, payload: {} },
        { kind: "occupancy", resourceId: occupant.resourceId, source: occupant.source, at: occupant.since,
          start: { id: crypto.randomUUID(), playerId: occupant.playerId, expiresAt: null, sessionIds: occupant.sessionIds } });
    }
  }

  return {
    /** What an action or a device signal says about who is on a resource. */
    /** Record what an action or signal says about who is on a resource; `started` is whoever it put on newly. */
    async observe(input: {
      resourceId: string;
      event: OccupancyEvent;
      at?: Date;
      deferStartCommit?: boolean;
    }): Promise<{
      started: { playerId: string } | null;
      counted: boolean;
      effect: Extract<EventEffect, { kind: "occupancy" }> | null;
    }> {
      const none = { started: null, counted: false, effect: null };
      const at = input.at ?? now();
      const [resource] = await settings(input.resourceId);
      if (!resource || resource.provider.held) return none;
      const { provider } = resource;
      const observation = input.event.kind === "action"
        ? provider.fromAction?.({ action: input.event.action, playerId: input.event.playerId }) ?? null
        : provider.fromSignal?.({
            name: input.event.name,
            payload: input.event.payload,
            playerId: input.event.playerId,
          }) ?? null;
      if (!observation) return none;
      // A reader identifies a player, but only billing for this resource permits a stay.
      if (input.event.kind === "signal" || input.event.action === "aime.scan") {
        const billable = await findBillableResource(db, shopId, resource.id);
        if (!billable) return none;
        const group = await findResourceGroup(db, shopId, resourceGroupIdOf(billable));
        if (!group?.enabled) return none;
        const pinned = await db.prepare(
          `SELECT json_extract(pricing_config_ids_json, '$[0]') AS plan FROM sessions
           WHERE shop_id=? AND player_id=? AND status='active'
           AND ((json_extract(metadata_json, '$.resourcePricingConfigId')=json_extract(pricing_config_ids_json, '$[0]')
             AND (json_extract(metadata_json, '$.resourceId')=? OR (? IS NULL AND json_extract(metadata_json, '$.resourceGroupId')=?)))
             OR (json_extract(metadata_json, '$.resourcePricingConfigId') IS NULL AND json_extract(metadata_json, '$.resourceId')=?
              AND json_extract(pricing_config_ids_json, '$[0]')=?)) LIMIT 1`,
        ).bind(shopId, observation.playerId, resource.id, billable.pricingConfigOverrideId, resourceGroupIdOf(billable),
          resource.id, billable.pricingConfigOverrideId ?? group.defaultPricingConfigId).first<{plan:string}>();
        const identityGroupIds = !pinned && group.identityPricingRules?.length
          ? await playerIdentityGroupIds(db, shopId, observation.playerId, at) : undefined;
        const planId = (pinned && (!billable.pricingConfigOverrideId || pinned.plan === billable.pricingConfigOverrideId) ? pinned.plan : null)
          ?? resolveResourcePlanId({ resource: billable, group, identityGroupIds });
        if (!planId || !await db.prepare(
          `SELECT 1 FROM sessions WHERE shop_id = ? AND player_id = ? AND status = 'active'
           AND json_extract(pricing_config_ids_json, '$[0]') = ? LIMIT 1`,
        ).bind(shopId, observation.playerId, planId).first()) return none;
      }
      await closeTimedOut(at, resource.id);
      const open = (await db.prepare(
        "SELECT * FROM resource_occupancies WHERE shop_id = ? AND resource_id = ? AND source = ? AND ended_at IS NULL",
      ).bind(shopId, resource.id, provider.capability).all<Row>()).results.map(toOpen);
      const plan = planObservation({ open, capacity: resource.capacity, observation });
      const expires = new Date(at.getTime() + resource.minutes * 60_000);
      const expiresIso = expires.toISOString();
      const effect: Extract<EventEffect, { kind: "occupancy" }> | null = plan.start
        ? {
            kind: "occupancy",
            resourceId: resource.id,
            source: provider.capability,
            at,
            ...(plan.end.length ? { close: plan.end } : {}),
            ...(plan.refresh.length ? { refresh: plan.refresh.map((id) => ({ id, expiresAt: expires })) } : {}),
            start: { id: crypto.randomUUID(), playerId: plan.start.playerId, expiresAt: expires },
          }
        : null;
      // A subscriber commits a start itself, as what came of the event it is hearing.
      if (input.deferStartCommit && effect) {
        return { started: { playerId: plan.start!.playerId }, counted: true, effect };
      }
      if (effect) {
        await record({ id: `occupancy.started:${effect.start!.id}`, name: "occupancy.started", playerId: effect.start!.playerId,
          resourceId: resource.id, occurredAt: at, payload: {} }, effect);
      } else {
        for (const end of plan.end) {
          const stay = open.find((candidate) => candidate.id === end.id)!;
          await ended({ id: end.id, resourceId: resource.id, playerId: stay.playerId, source: provider.capability }, end.reason as EndReason, at);
        }
        // Seeing someone already there only keeps their stay alive.
        const renewals = plan.refresh.map((id) =>
          db.prepare("UPDATE resource_occupancies SET last_seen_at = ?, expires_at = ? WHERE shop_id = ? AND id = ? AND ended_at IS NULL")
            .bind(at.toISOString(), expiresIso, shopId, id));
        if (renewals.length) await db.batch(renewals);
      }
      return { started: plan.start ? { playerId: plan.start.playerId } : null, counted: true, effect };
    },

    /** A held occupant left on their own (got up from a seat). */
    async left(input: { resourceId: string; playerId: string; at?: Date }): Promise<void> {
      const stays = (await db.prepare(
        "SELECT * FROM resource_occupancies WHERE shop_id = ? AND resource_id = ? AND player_id = ? AND ended_at IS NULL",
      ).bind(shopId, input.resourceId, input.playerId).all<Row>()).results;
      for (const row of stays)
        await ended({ id: row.id, resourceId: row.resource_id, playerId: row.player_id, source: row.source }, "left", input.at ?? now());
    },

    syncHeld,

    /**
     * Whether a player holds a place on the resource that a capability keeps
     * itself (a seat). Such a place is backed by billing that runs for it, so
     * holding it counts as using the resource even when the resource's own plan
     * was replaced (a table that started playing ends its waiting plan).
     */
    async holds(resourceId: string, playerId: string): Promise<boolean> {
      for (const provider of heldProviders) {
        const held = await provider.held!(db, shopId);
        if (held.some((occupant) => occupant.resourceId === resourceId && occupant.playerId === playerId)) return true;
      }
      return false;
    },

    /** Every resource that can be occupied, with who is on it now. */
    async current(): Promise<ResourceOccupancy[]> {
      const at = now();
      await syncHeld(at);
      const resources = await settings();
      const rows = (await db.prepare(
        `SELECT o.*,
           EXISTS (SELECT 1 FROM sessions s WHERE s.shop_id = o.shop_id AND s.player_id = o.player_id AND s.status = 'active') AS billing
         FROM resource_occupancies o
         WHERE o.shop_id = ? AND o.ended_at IS NULL AND (o.expires_at IS NULL OR o.expires_at > ?)
         ORDER BY o.started_at, o.rowid`,
      ).bind(shopId, at.toISOString()).all<Row>()).results;
      const names = await resolveShopPlayerDisplayNames(db, shopId, rows.map((r) => r.player_id));
      return resources.map((resource) => ({
        resourceId: resource.id,
        name: resource.name,
        capacity: resource.capacity,
        source: resource.provider.capability,
        occupants: rows
          .filter((row) => row.resource_id === resource.id && row.source === resource.provider.capability)
          .map((row) => ({
            playerId: row.player_id,
            displayName: names.get(row.player_id) ?? row.player_id,
            since: new Date(row.started_at),
            lastSeenAt: new Date(row.last_seen_at),
            expiresAt: row.expires_at ? new Date(row.expires_at) : null,
            billing: !!row.billing,
          })),
      }));
    },

    /** Stays on one resource, newest first. */
    async history(resourceId: string, options: { limit?: number; before?: Date } = {}): Promise<OccupancyHistoryEntry[]> {
      const at = now();
      await syncHeld(at);
      await closeTimedOut(at, resourceId);
      const rows = (await db.prepare(
        `SELECT o.* FROM resource_occupancies o
         WHERE o.shop_id = ? AND o.resource_id = ? AND o.started_at < ?
         ORDER BY o.started_at DESC, o.rowid DESC LIMIT ?`,
      ).bind(shopId, resourceId, options.before?.toISOString() ?? "9999-12-31T23:59:59.999Z", Math.min(options.limit ?? 50, 200)).all<Row>()).results;
      const names = await resolveShopPlayerDisplayNames(db, shopId, rows.map((r) => r.player_id));
      return rows.map((row) => ({
        id: row.id,
        playerId: row.player_id,
        displayName: names.get(row.player_id) ?? row.player_id,
        source: row.source,
        startedAt: new Date(row.started_at),
        lastSeenAt: new Date(row.last_seen_at),
        endedAt: row.ended_at ? new Date(row.ended_at) : null,
        endReason: (row.end_reason as OccupancyHistoryEntry["endReason"]) ?? null,
      }));
    },
  };
}

export type OccupancyService = ReturnType<typeof createOccupancy>;

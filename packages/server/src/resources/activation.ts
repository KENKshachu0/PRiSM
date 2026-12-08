/**
 * Starting a plan for a player, from anywhere.
 *
 * Every start names its target the same way: a resource (whose plan it bills)
 * or a plan. There is no default plan to fall back on: the front desk is a
 * resource, and so is a bot. The scan page, the front desk, staff and the bot
 * all start through `activate`, so a start everywhere
 * has the same preview, the same placeholder rule for a shop without time
 * plans, and the same answer to whether anything new started.
 *
 * Every resource with a plan, with or without hardware, needs that plan to be
 * running for the player who uses it; a resource without one is free and needs
 * nothing. This service never decides
 * what a resource's hardware may do; capabilities and their business rules
 * (table seats, door codes) stay where they are.
 */
import type { D1DatabaseLike } from "@prism/adapter-d1";
import type {
  CapProgress,
  PricingActivationResult,
  PricingSessionOrchestrator,
  PricingSessionTransitionItem,
} from "@prism/application";
import { rulesForPricingTier, buildPricingRelationGraph, isStartablePricingKind, PLACEHOLDER_PRICING_CONFIG_ID, PrismDomainError, type PricingConfig, type Session, type SessionRepository } from "@prism/core";
import { resolveResourcePlanId, resourceGroupIdOf } from "./billing.js";
import { findBillableResource, findResourceGroup } from "./repository.js";

/** What a start names: a resource's plan, or a plan. */
export type BillingTarget = {
  playerId: string;
  resourceId?: string;
  pricingConfigId?: string;
};

export type BillingActivation = PricingActivationResult & {
  /** False when the target plan was already billing and nothing new started for it. */
  created: boolean;
};

export type ResourceBillingPreview = {
  resourceId?: string;
  pricingConfigId: string;
  planName: string;
  /** False when the plan already runs and confirming would change nothing. */
  changed: boolean;
  started: PricingSessionTransitionItem[];
  stopped: PricingSessionTransitionItem[];
  kept: PricingSessionTransitionItem[];
  /** Pass back on confirmation so a changed state is refused, not applied. */
  revision: string;
};

/** One plan the scanned resource bills, as the player's release defines it. */
export type ResourcePlanRule = {
  config: PricingConfig;
  /** The resource's own plan, or a plan it requires (directly or through another). */
  role: "resource" | "required";
  /** For a required plan: the plan that requires it. */
  requiredBy?: string;
};

/** Where the resource's plan comes from, and every plan that will bill with it. */
export type ResourcePlanRules = {
  source: { kind: "resource" | "group"; groupName?: string };
  plans: ResourcePlanRule[];
  /** How far each cap over these plans is used up now; only when asked for. */
  caps?: CapProgress;
};

export type ResourceBilling = {
  /** The resource's plan, or null when it is free. */
  planOf(resourceId: string): Promise<string | null>;
  preview(input: BillingTarget): Promise<ResourceBillingPreview>;
  activate(input: BillingTarget & {
    expectedRevision?: string;
    /** Display text only. */
    label?: string;
    metadata?: Record<string, unknown>;
  }): Promise<BillingActivation>;
  /** The plans scanning this resource bills; table may select its game plan instead of its waiting plan. */
  rulesOf(input: { resourceId: string; playerId: string; pricingConfigId?: string; selection?: Pick<ResourceBillingPreview, "started" | "kept"> | null; withCaps?: boolean }): Promise<ResourcePlanRules | null>;
  /** The running session of the resource's plan; null when the player must confirm first, or the resource is free. */
  activeSession(input: { resourceId: string; playerId: string }): Promise<Session | null>;
  /** Whether the player may use the resource now: it is free, or its plan runs for them. */
  admits(input: { resourceId: string; playerId: string }): Promise<boolean>;
};

export function createResourceBilling(dependencies: {
  db: D1DatabaseLike;
  shopId: string;
  pricingCatalog(playerId: string): Promise<readonly PricingConfig[]>;
  sessions: Pick<SessionRepository, "findActiveByPlayerId">;
  pricingSessions: PricingSessionOrchestrator;
  /**
   * A shop that bills but has no time plan yet keeps one unpriced placeholder
   * session per visit, as it always has; this starts or reuses it.
   */
  startPlaceholder(input: { playerId: string; label?: string; metadata?: Record<string, unknown>; resourceId?: string }): Promise<Session & { status: "active" }>;
  /** Runs under the player's billing lock, so the target is resolved against the state it changes. */
  withPlayerLock<T>(playerId: string, action: () => Promise<T>): Promise<T>;
  /** The caps over some plans of the player's release, counting what was charged in their windows so far. */
  capProgress?(input: { playerId: string | null; configs: readonly PricingConfig[]; planIds: readonly string[]; tierIds: ReadonlyMap<string, string | null | undefined> }): Promise<CapProgress>;
  now: () => Date;
}): ResourceBilling {
  const unpriced = async (playerId: string) =>
    !(await dependencies.pricingCatalog(playerId)).some((config) => config.kind === "time.priority");
  const placeholderOf = async (playerId: string) =>
    (await dependencies.sessions.findActiveByPlayerId(playerId)).find((session) => !session.pricingConfigId) ?? null;
  const unpricedTransition = (changed: boolean) => ({
    action: "activate" as const,
    targetPricingConfigId: PLACEHOLDER_PRICING_CONFIG_ID,
    started: [],
    stopped: [],
    kept: [],
    revision: "",
    changed,
    at: dependencies.now(),
  });
  async function bindingOf(resourceId: string) {
    const resource = await findBillableResource(dependencies.db, dependencies.shopId, resourceId);
    if (!resource) throw new PrismDomainError("没有找到这个资源", "DEVICE_NOT_FOUND");
    const group = await findResourceGroup(dependencies.db, dependencies.shopId, resourceGroupIdOf(resource));
    const planId = resolveResourcePlanId({ resource, group });
    const source: ResourcePlanRules["source"] = resource.pricingConfigOverrideId
      ? { kind: "resource" }
      : { kind: "group", groupName: group!.name };
    return { planId, source };
  }

  const planOf = async (resourceId: string) => (await bindingOf(resourceId)).planId;

  /** Starting or previewing a free resource is a caller's mistake: it has nothing to start. */
  async function billedPlanOf(resourceId: string) {
    const planId = await planOf(resourceId);
    if (!planId) throw new PrismDomainError("这里不计费，无需确认", "RESOURCE_NOT_BILLED");
    return planId;
  }

  async function activeSession(input: { resourceId: string; playerId: string }) {
    const pricingConfigId = await planOf(input.resourceId);
    if (!pricingConfigId) return null;
    // A player already billing this plan is the common case, and needs no catalog to tell.
    const active = await dependencies.sessions.findActiveByPlayerId(input.playerId);
    const running = active.find((session) => session.pricingConfigId === pricingConfigId);
    if (running) return running;
    return (await unpriced(input.playerId)) ? placeholderOf(input.playerId) : null;
  }

  /** A start names what it bills; a resource named must have a plan. */
  async function assertTarget(target: BillingTarget) {
    if (target.resourceId) await billedPlanOf(target.resourceId);
    else if (!target.pricingConfigId) throw new PrismDomainError("请选择计费方案或资源", "PRICING_TARGET_REQUIRED");
  }

  const targetPlanOf = (target: BillingTarget) => {
    if (target.resourceId) return billedPlanOf(target.resourceId);
    if (target.pricingConfigId) return Promise.resolve(target.pricingConfigId);
    throw new PrismDomainError("请选择计费方案或资源", "PRICING_TARGET_REQUIRED");
  };

  return {
    planOf,

    async preview(input) {
      const resource = input.resourceId ? { resourceId: input.resourceId } : {};
      await assertTarget(input);
      if (await unpriced(input.playerId)) {
        return {
          ...resource,
          pricingConfigId: PLACEHOLDER_PRICING_CONFIG_ID,
          planName: "计费",
          ...unpricedTransition(!(await placeholderOf(input.playerId))),
        };
      }
      const pricingConfigId = await targetPlanOf(input);
      const transition = await dependencies.pricingSessions.previewActivate({ playerId: input.playerId, pricingConfigId });
      const catalog = await dependencies.pricingCatalog(input.playerId);
      return {
        ...resource,
        pricingConfigId,
        planName: catalog.find((config) => config.id === pricingConfigId)?.name ?? pricingConfigId,
        changed: transition.changed,
        started: transition.started,
        stopped: transition.stopped,
        kept: transition.kept,
        revision: transition.revision,
      };
    },

    activate(input) {
      return dependencies.withPlayerLock(input.playerId, async () => {
        await assertTarget(input);
        if (await unpriced(input.playerId)) {
          if (input.expectedRevision) throw new PrismDomainError("计费状态已变化，请重新确认", "PRICING_STATE_REVISION_MISMATCH");
          const running = await placeholderOf(input.playerId);
          const session = running
            ? { ...running, status: "active" as const }
            : await dependencies.startPlaceholder({
                playerId: input.playerId,
                ...(input.label ? { label: input.label } : {}),
                ...(input.metadata ? { metadata: input.metadata } : {}),
                ...(input.resourceId ? { resourceId: input.resourceId } : {}),
              });
          return { ...unpricedTransition(!running), session, created: !running };
        }
        const pricingConfigId = await targetPlanOf(input);
        // A session started for a resource remembers it: a table seat ends
        // the waiting session on getting up only when it was started for that table.
        const metadata = input.resourceId ? { ...input.metadata, resourceId: input.resourceId } : input.metadata;
        const result = await dependencies.pricingSessions.activate({
          playerId: input.playerId,
          pricingConfigId,
          ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
          ...(input.label ? { label: input.label } : {}),
          ...(metadata ? { metadata } : {}),
          ...(input.resourceId ? { resourceId: input.resourceId } : {}),
        });
        return { ...result, created: result.started.some((item) => item.planId === pricingConfigId) };
      });
    },

    async rulesOf(input) {
      const binding = await bindingOf(input.resourceId);
      const planId = input.pricingConfigId ?? binding.planId;
      const source = input.pricingConfigId && input.pricingConfigId !== binding.planId ? { kind: "resource" as const } : binding.source;
      if (!planId || await unpriced(input.playerId)) return null;
      const catalog = await dependencies.pricingCatalog(input.playerId);
      const graph = buildPricingRelationGraph(catalog.filter((config) => isStartablePricingKind(config.kind)));
      // Dependencies first from the graph; the resource's own plan leads on the page.
      const closure = graph.requireClosure(planId).reverse();
      const selections = new Map([...(input.selection?.started ?? []), ...(input.selection?.kept ?? [])]
        .map(item => [item.planId, item.pricingTierId]));
      const effective = catalog.map(config => {
        if (config.kind !== "time.priority" || !config.provider.identityTiers?.length) return config;
        const { identityTiers, ...provider } = config.provider;
        return { ...config, provider: { ...provider, rules: rulesForPricingTier(config.provider, selections.get(config.id) ?? null) } };
      });
      const byId = new Map(effective.map(config => [config.id, config]));
      const caps = input.withCaps && dependencies.capProgress
        ? await dependencies.capProgress({ playerId: input.playerId || null, configs: catalog, planIds: closure, tierIds: selections })
        : undefined;
      return {
        source,
        ...(caps ? { caps } : {}),
        plans: closure.map((id) => {
          const requiredBy = id === planId ? undefined : closure.find((other) => graph.requiresOf(other).includes(id));
          return {
            config: byId.get(id)!,
            role: id === planId ? "resource" as const : "required" as const,
            ...(requiredBy ? { requiredBy: byId.get(requiredBy)?.name ?? requiredBy } : {}),
          };
        }),
      };
    },

    activeSession,

    async admits(input) {
      return !(await planOf(input.resourceId)) || !!(await activeSession(input));
    },
  };
}

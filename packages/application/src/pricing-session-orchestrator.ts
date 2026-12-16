/**
 * The single way pricing sessions start and stop.
 *
 * Every entry point (player scan, front desk, cashier, integration, table)
 * asks this service to activate or deactivate a plan instead of writing sessions
 * itself. The service resolves the relation graph of the release the player is
 * billed under, plans the transition, refuses states the graph does not allow,
 * and commits every change of one transition at one instant as the effect of
 * one event: a visit starting, or one being stopped.
 *
 * Prices are never touched here: which sessions are open is orchestrated, what
 * they cost is still the pricing engine's business.
 */
import {
  activePlanSessions,
  buildPricingRelationGraph,
  closeSession,
  planActivation,
  planDeactivation,
  PrismDomainError,
  isStartablePricingKind,
  relationsOf,
  pricingTierName,
  resolveEffectivePricing,
  lockedPricingTierId,
  selectPricingTierId,
  satisfiesPricingRelations,
  startSession,
  transitionRevision,
  type ActivePlanSession,
  type OperationLockRepository,
  type PricingConfig,
  type Session,
  type SessionRepository,
  type SessionTransitionWrite,
  type ShopEventStore,
  type TransitionPlan,
} from "@prism/core";
import { actingStaff } from "./event-actor";
import { PLAYER_BILLING_LOCK_SCOPE, withOperationLease } from "./operation-lock";

export type PricingSessionTransitionItem = {
  planId: string;
  planName: string;
  pricingTierId?: string | null;
  pricingTierName?: string;
  sessionId?: string;
  startedAt?: Date;
  /** `requested`, `required-by-<plan>`, `conflicts-with-target`, `requires-target`, `kept` */
  reason: string;
};

export type PricingSessionTransition = {
  action: "activate" | "deactivate";
  targetPricingConfigId: string;
  started: PricingSessionTransitionItem[];
  stopped: PricingSessionTransitionItem[];
  kept: PricingSessionTransitionItem[];
  /** Fingerprint of the state the transition was planned from. */
  revision: string;
  /** Whether confirming (or this call) starts or stops at least one session. */
  changed: boolean;
  at: Date;
};

export type PricingActivationResult = PricingSessionTransition & {
  /** The target plan's active session afterwards, reused or newly started. */
  session: Session & { status: "active" };
};

export type PricingSessionState = {
  playerId: string;
  active: { planId: string; planName: string; sessionId: string; startedAt: Date }[];
  /** Plans that may be started right now, with their relations. */
  available: { planId: string; name: string; requires: string[]; conflicts: string[] }[];
  revision: string;
};

export type PricingActivationInput = {
  playerId: string;
  pricingConfigId: string;
  /** The revision the caller previewed; a stale one is refused, not applied. */
  expectedRevision?: string;
  /** Display text only; nothing decides anything from it. */
  label?: string;
  /** Id for the target's session when it starts, for callers that reference it beforehand. */
  sessionId?: string;
  metadata?: Record<string, unknown>;
  /** Shared instant for callers that move several players at once. */
  at?: Date;
  /** The resource the start was asked at, kept on its event. */
  resourceId?: string;
};

export type PricingDeactivationInput = {
  playerId: string;
  pricingConfigId: string;
  expectedRevision?: string;
  at?: Date;
};

export type PricingSessionOrchestratorDependencies = {
  sessions: SessionRepository;
  /** Where a start or a stop is committed. */
  events: ShopEventStore;
  operationLocks?: OperationLockRepository;
  /**
   * Every config of the release the player is billed under: the release their
   * unsettled bill is pinned to, otherwise the current one. Disabled and
   * archived configs are included so relation targets always resolve.
   */
  pricingCatalog(playerId: string): Promise<readonly PricingConfig[]>;
  identityGroupIds?(playerId: string, at: Date): Promise<ReadonlySet<string>>;
  /** Display label for a started session the caller did not label; display only. */
  labelOf?(planId: string, catalog: readonly PricingConfig[]): string | undefined;
  /** False when a plan's own rules do not bill at `at`. */
  canStartPlanAt?(input: {
    playerId: string;
    config: Extract<PricingConfig, { kind: "time.priority" }>;
    at: Date;
  }): Promise<boolean> | boolean;
  now: () => Date;
  id: () => string;
};

export type PricingSessionOrchestrator = {
  /**
   * Plan several changes without committing them, for a caller that commits them
   * with something else of its own (a table move). It holds the player's billing
   * lock through that commit.
   */
  prepare(playerId: string, changes: readonly PricingSessionChange[]): Promise<SessionTransitionWrite & { active: Session[]; transitions: PricingSessionTransition[] }>;
  getActive(playerId: string): Promise<PricingSessionState>;
  previewActivate(input: PricingActivationInput): Promise<PricingSessionTransition>;
  activate(input: PricingActivationInput): Promise<PricingActivationResult>;
  previewDeactivate(input: PricingDeactivationInput): Promise<PricingSessionTransition>;
  deactivate(input: PricingDeactivationInput): Promise<PricingSessionTransition & { closed: (Session & { status: "closed"; endedAt: Date })[] }>;
};

export type PricingSessionChange =
  | ({ action: "activate" } & Omit<PricingActivationInput, "playerId">)
  | ({ action: "deactivate" } & Omit<PricingDeactivationInput, "playerId">);

export function createPricingSessionOrchestrator(
  dependencies: PricingSessionOrchestratorDependencies,
): PricingSessionOrchestrator {
  type LoadedState = {
    configs: readonly PricingConfig[];
    graph: ReturnType<typeof buildPricingRelationGraph>;
    active: ActivePlanSession[];
    byPlan: Map<string, Session>;
  };

  function stateOf(configs: readonly PricingConfig[], sessions: readonly Session[]): LoadedState {
    const graph = buildPricingRelationGraph(configs.filter((config) => isStartablePricingKind(config.kind)));
    const active = activePlanSessions(sessions);
    const byPlan = new Map<string, Session>();
    for (const entry of active) {
      const session = sessions.find((candidate) => candidate.id === entry.sessionId);
      if (session) byPlan.set(entry.planId, session);
    }
    return { configs, graph, active, byPlan };
  }

  async function load(playerId: string): Promise<LoadedState> {
    return stateOf(await dependencies.pricingCatalog(playerId), await dependencies.sessions.findActiveByPlayerId(playerId));
  }

  function lease<T>(playerId: string, action: () => Promise<T>): Promise<T> {
    return withOperationLease(
      {
        repository: dependencies.operationLocks,
        scope: PLAYER_BILLING_LOCK_SCOPE,
        resourceId: playerId,
        id: dependencies.id,
        now: dependencies.now,
      },
      action,
    );
  }

  function assertRevision(expected: string | undefined, actual: string) {
    if (expected !== undefined && expected !== actual) {
      throw new PrismDomainError("计费状态已变化，请重新确认", "PRICING_STATE_REVISION_MISMATCH");
    }
  }

  type Start = { config: PricingConfig; tierId: string | null };

  async function planStart(input: PricingActivationInput, state: LoadedState, at: Date) {
    const plan = planActivation({ targetPricingConfigId: input.pricingConfigId, active: state.active, graph: state.graph });
    const configs = new Map(state.configs.map(config => [config.id, config]));
    const starts = new Map<string, Start>();
    let groups: ReadonlySet<string> | undefined;
    for (const id of plan.startPlanIds) {
      const config = configs.get(id)!;
      let tierId = null;
      if (config.kind === "time.priority" && config.provider.identityTiers?.length) {
        if (!dependencies.identityGroupIds)
          throw new PrismDomainError("Tiered pricing needs an identity group reader.", "PRICING_IDENTITY_GROUP_READER_REQUIRED");
        groups ??= await dependencies.identityGroupIds(input.playerId, at);
        tierId = selectPricingTierId(config.provider, groups);
      }
      starts.set(id, { config, tierId });
    }

    // A dependency without tiers can change the quoted price too.
    const prices = Array.from(starts.values(), ({ config, tierId }) => [
      config.id, config.versionId ?? config.updatedAt.toISOString(), tierId,
    ]);
    // A time plan shares all enabled caps in its release, including windows that open later.
    // Sort the version UUIDs in the same order as the binding trigger, independent of catalog order.
    const capVersionIds = [...starts.values()].some(({ config }) => config.kind === "time.priority")
      ? state.configs
          .filter(config => config.kind === "time.cap" && config.enabled && config.status !== "archived")
          .map(config => config.versionId ?? JSON.stringify([config.id, config.updatedAt.toISOString()]))
          .sort()
      : [];
    plan.revision = JSON.stringify([plan.revision, input.pricingConfigId, prices, ...capVersionIds]);
    assertRevision(input.expectedRevision, plan.revision);
    for (const { config, tierId } of starts.values()) {
      if (config.kind !== "time.priority" || !dependencies.canStartPlanAt) continue;
      const effective = resolveEffectivePricing(config, tierId);
      if (!await dependencies.canStartPlanAt({ playerId: input.playerId, config: effective, at })) {
        throw new PrismDomainError("Player cannot start a billing session outside billable business intervals.", "PLAYER_SESSION_OUTSIDE_BILLABLE_TIME");
      }
    }
    return { plan, starts, capVersionIds };
  }

  function describe(input: {
    action: "activate" | "deactivate";
    targetPricingConfigId: string;
    configs: readonly PricingConfig[];
    plan: TransitionPlan;
    byPlan: ReadonlyMap<string, Session>;
    created?: readonly Session[];
    starts?: ReadonlyMap<string, Start>;
    changed: boolean;
    at: Date;
  }): PricingSessionTransition {
    const item = (planId: string): PricingSessionTransitionItem => {
      const session = input.byPlan.get(planId) ?? input.created?.find((candidate) => candidate.pricingConfigId === planId);
      const config = input.configs.find(config => config.id === planId);
      const tier = session && config ? lockedPricingTierId(session, config) : input.starts?.get(planId)?.tierId ?? null;
      return {
        planId,
        planName: config?.name ?? planId,
        ...(config?.kind === "time.priority" && config.provider.identityTiers?.length ? { pricingTierId: tier, pricingTierName: pricingTierName(config.provider, tier) } : {}),
        reason: input.plan.reasonByPlanId[planId] ?? "kept",
        ...(session ? { sessionId: session.id, startedAt: session.startedAt } : {}),
      };
    };
    return {
      action: input.action,
      targetPricingConfigId: input.targetPricingConfigId,
      started: input.plan.startPlanIds.map(item),
      stopped: input.plan.stopPlanIds.map(item),
      kept: input.plan.keepPlanIds.map(item),
      revision: input.plan.revision,
      changed: input.changed,
      at: input.at,
    };
  }

  /** Refuses a planned end state the graph does not allow, before anything is written. */
  function assertSatisfiedAfter(state: LoadedState, plan: TransitionPlan) {
    const after = new Set([...plan.keepPlanIds, ...plan.startPlanIds]);
    if (!satisfiesPricingRelations(state.graph, after)) {
      throw new PrismDomainError("当前计费状态与方案关系不一致，请联系店员处理", "PRICING_STATE_INCONSISTENT");
    }
  }

  /** What activating would stop and start from `state`, and what to answer about it. */
  async function activation(input: PricingActivationInput, state: LoadedState, at: Date) {
    const { plan, starts, capVersionIds } = await planStart(input, state, at);

    // Stopping something while the target already runs means the live state
    // breaks the relations. A plain repeat must not end sessions nobody
    // agreed to end; a caller confirming a preview's revision may.
    const targetRunning = state.byPlan.has(input.pricingConfigId);
    if (targetRunning && plan.stopPlanIds.length > 0 && input.expectedRevision === undefined) {
      throw new PrismDomainError("当前计费状态与方案关系不一致，请联系店员处理", "PRICING_STATE_INCONSISTENT");
    }
    assertSatisfiedAfter(state, plan);

    const labelFor = (planId: string) => {
      const label = planId === input.pricingConfigId && input.label ? input.label : dependencies.labelOf?.(planId, state.configs);
      return label ? { label } : {};
    };
    const close = plan.stopPlanIds.map((planId) => closeSession({ session: state.byPlan.get(planId)!, now: at }));
    // Only the server may pin plan, tier and cap versions.
    const { pricingTierId: _tier, pricingTierVersionId: _version, pricingCapVersionIds: _caps, ...metadata } = input.metadata ?? {};
    const create = Array.from(starts, ([planId, { config, tierId }]) =>
      startSession({
        playerId: input.playerId,
        now: at,
        id: planId === input.pricingConfigId && input.sessionId ? input.sessionId : dependencies.id(),
        pricingConfigId: planId,
        ...labelFor(planId),
        metadata: {
          ...metadata,
          ...(config.versionId && { pricingTierVersionId: config.versionId }),
          // An empty list also guards against the first cap being added before the insert.
          ...(config.versionId && config.kind === "time.priority" && { pricingCapVersionIds: capVersionIds }),
          ...(config.kind === "time.priority" && config.provider.identityTiers?.length && { pricingTierId: tierId }),
        },
      }),
    );

    const session = state.byPlan.get(input.pricingConfigId) ?? create.find((item) => item.pricingConfigId === input.pricingConfigId)!;
    const result: PricingActivationResult = {
      ...describe({
        action: "activate",
        targetPricingConfigId: input.pricingConfigId,
        configs: state.configs,
        plan,
        byPlan: state.byPlan,
        created: create,
        starts,
        changed: close.length > 0 || create.length > 0,
        at,
      }),
      session: { ...session, status: "active" as const },
    };
    return { close, create, result };
  }

  function deactivation(input: PricingDeactivationInput, state: LoadedState, at: Date) {
    assertRevision(input.expectedRevision, transitionRevision(state.active));
    const plan = planDeactivation({ targetPricingConfigId: input.pricingConfigId, active: state.active, graph: state.graph });
    const close = plan.stopPlanIds.map((planId) => closeSession({ session: state.byPlan.get(planId)!, now: at }));
    const result = {
      ...describe({
        action: "deactivate",
        targetPricingConfigId: input.pricingConfigId,
        configs: state.configs,
        plan,
        byPlan: state.byPlan,
        changed: close.length > 0,
        at,
      }),
      closed: close,
    };
    return { close, create: [] as Session[], result };
  }

  /**
   * Commits one transition: a start when it opens anything, otherwise a stop.
   * The event names the session the change was about; every session it stopped
   * and started is in its effect.
   */
  async function commit(
    change: { close: readonly Session[]; create: readonly Session[] },
    about: Session,
    input: { playerId: string; resourceId?: string; metadata?: Record<string, unknown> },
    at: Date,
  ) {
    await dependencies.events.commit({
      id: crypto.randomUUID(),
      name: change.create.length ? "session.started" : "session.stopped",
      playerId: input.playerId,
      ...actingStaff(input),
      ...(input.resourceId ? { resourceId: input.resourceId } : {}),
      occurredAt: at,
      payload: { sessionId: about.id, pricingConfigId: about.pricingConfigId ?? null },
    }, [{ kind: "visit", close: change.close, open: change.create }]);
  }

  return {
    async prepare(playerId, changes) {
      const original = await dependencies.sessions.findActiveByPlayerId(playerId);
      const staged = new Map(original.map(session => [session.id, session]));
      const catalog = await dependencies.pricingCatalog(playerId);
      const transitions: PricingSessionTransition[] = [];
      for (const change of changes) {
        // Each change is planned on what the ones before it leave running.
        const state = stateOf(catalog, [...staged.values()].filter(session => session.status === "active"));
        const input = { ...change, playerId };
        const at = input.at ?? dependencies.now();
        const planned = change.action === "activate"
          ? await activation(input as PricingActivationInput, state, at)
          : deactivation(input as PricingDeactivationInput, state, at);
        for (const session of [...planned.close, ...planned.create]) staged.set(session.id, session);
        transitions.push(planned.result);
      }
      return {
        close: original.filter(session => staged.get(session.id)?.status === "closed").map(session => staged.get(session.id)!),
        create: [...staged.values()].filter(session => session.status === "active" && !original.some(before => before.id === session.id)),
        active: [...staged.values()].filter(session => session.status === "active"),
        transitions,
      };
    },
    async getActive(playerId) {
      const { configs, graph, active } = await load(playerId);
      const nameOf = (planId: string) => configs.find((config) => config.id === planId)?.name ?? planId;
      return {
        playerId,
        active: active.map((entry) => ({ ...entry, planName: nameOf(entry.planId) })),
        available: configs
          .filter((config) => graph.isStartable(config.id))
          .map((config) => ({ planId: config.id, name: config.name, ...relationsOf(config) })),
        revision: transitionRevision(active),
      };
    },

    async previewActivate(input) {
      const at = input.at ?? dependencies.now();
      const state = await load(input.playerId);
      const { plan, starts } = await planStart(input, state, at);
      return describe({
        action: "activate",
        starts,
        targetPricingConfigId: input.pricingConfigId,
        configs: state.configs,
        plan,
        byPlan: state.byPlan,
        changed: plan.startPlanIds.length > 0 || plan.stopPlanIds.length > 0,
        at,
      });
    },

    activate(input) {
      return lease(input.playerId, async () => {
        const at = input.at ?? dependencies.now();
        const { close, create, result } = await activation(input, await load(input.playerId), at);
        if (result.changed) {
          // About the target when it started, otherwise about the first session that moved.
          const about = create.find((session) => session.id === result.session.id) ?? create[0] ?? close[0]!;
          await commit({ close, create }, about, input, at);
        }
        return result;
      });
    },

    async previewDeactivate(input) {
      const at = input.at ?? dependencies.now();
      const state = await load(input.playerId);
      const plan = planDeactivation({ targetPricingConfigId: input.pricingConfigId, active: state.active, graph: state.graph });
      return describe({
        action: "deactivate",
        targetPricingConfigId: input.pricingConfigId,
        configs: state.configs,
        plan,
        byPlan: state.byPlan,
        changed: !plan.alreadyInactive,
        at,
      });
    },

    deactivate(input) {
      return lease(input.playerId, async () => {
        const at = input.at ?? dependencies.now();
        const state = await load(input.playerId);
        const { close, create, result } = deactivation(input, state, at);
        if (close.length) await commit({ close, create }, state.byPlan.get(input.pricingConfigId)!, { playerId: input.playerId }, at);
        return result;
      });
    },
  };
}

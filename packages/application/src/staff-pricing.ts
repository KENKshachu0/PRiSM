import { buildPricingRelationGraph, relationsOf, buildPriorityTimePricingTimeline, buildTimeCapPricingTimeline, convertPricingRuleClock, PrismDomainError, quantizePricingProvider, validatePricingConfig } from "@prism/core";
import type {
  PricingConfig,
  PriorityTimePricingRule,
  TimeCapPricingRule,
  PricingConfigKind,
  PricingConfigRelations,
  PricingConfigRepository,
  PriorityTimePricingTimeline,
  ShopEventStore,
} from "@prism/core";
import { commitSetupEdit, unchanged } from "./config-commit";

export type StaffCreatePricingConfigInput = {
  /** Who asked, for the event. */
  staffId?: string | null;
  kind: PricingConfigKind;
  name: string;
  enabled: boolean;
  provider: PricingConfig["provider"];
  /** Only `time.priority` plans may declare relations. */
  relations?: PricingConfigRelations;
};

export type StaffUpdatePricingConfigInput = {
  staffId?: string | null;
  pricingConfigId: string;
  name: string;
  enabled: boolean;
  provider: PricingConfig["provider"];
  /** Omitted keeps the plan's current relations. */
  relations?: PricingConfigRelations;
};

export type StaffPricingServiceDependencies = {
  pricingConfigs: PricingConfigRepository;
  events: ShopEventStore;
  /** What else bills through a plan (resource groups, resources, the shop default), by display name. */
  planUsers?(planId: string): Promise<string[]>;
  validateIdentityGroups?(config: PricingConfig): Promise<void>;
  getDefaultTimeZone?: () => Promise<string | undefined>;
  id: () => string;
  now: () => Date;
};

export type StaffPricingService = {
  createPricingConfig(input: StaffCreatePricingConfigInput): Promise<PricingConfig>;
  updatePricingConfig(input: StaffUpdatePricingConfigInput): Promise<PricingConfig>;
  archivePricingConfig(input: { pricingConfigId: string; staffId?: string | null }): Promise<PricingConfig>;
  restorePricingConfig(input: { pricingConfigId: string; staffId?: string | null }): Promise<PricingConfig>;
  listPricingConfigs(): Promise<PricingConfig[]>;
  getPricingTimeline(input: { pricingConfigId: string; localDate: string }): Promise<PriorityTimePricingTimeline>;
  previewPricingTimeline(input: {
    provider:
      | Extract<PricingConfig, { kind: "time.priority" }>["provider"]
      | Extract<PricingConfig, { kind: "time.cap" }>["provider"];
    localDate: string;
    displayTimeZone?: string;
  }): Promise<PriorityTimePricingTimeline>;
};

export function createStaffPricingService(dependencies: StaffPricingServiceDependencies): StaffPricingService {
  /** Saves a plan as one event, unless it already reads that way. Answers it as it is stored. */
  async function save(event: string, before: PricingConfig | null, after: PricingConfig, staffId?: string | null): Promise<PricingConfig> {
    await dependencies.validateIdentityGroups?.(after);
    // A plan with no relations reads the same whether it says so or says nothing.
    const told = (config: PricingConfig) => ({ ...config, relations: relationsOf(config) });
    if (before && unchanged(told(before), told(after), ["updatedAt", "versionId", "version"])) return before;
    await commitSetupEdit(dependencies, { name: event, title: after.name, staffId }, { kind: "pricing_plan", before, after });
    return await dependencies.pricingConfigs.findById(after.id) ?? after;
  }

  return {
    async createPricingConfig(input) {
      const now = dependencies.now();
      const base = {
        id: dependencies.id(),
        name: input.name,
        enabled: input.enabled,
        status: "active" as const,
        createdAt: now,
        updatedAt: now,
      };
      // Spending history is keyed by the provider ID, so a provider never goes without one.
      const provider = { ...input.provider, id: input.provider.id || base.id } as typeof input.provider;
      assertNoNewDateTimeRange(provider, null);
      const config = withRelations(await createPricingConfigForKind(input.kind, provider, base, dependencies), input.relations);

      validatePricingConfig(config);
      await assertRelationGraphHolds(config, dependencies);
      return save("pricing_plan.created", null, config, input.staffId);
    },

    async updatePricingConfig(input) {
      const existing = await dependencies.pricingConfigs.findById(input.pricingConfigId);
      if (!existing) {
        throw new PrismDomainError("Pricing config not found.", "PRICING_CONFIG_NOT_FOUND");
      }
      const status = existing.status ?? "active";
      assertNoNewDateTimeRange(input.provider, existing);

      const config = withRelations(
        await createPricingConfigForKind(
          existing.kind,
          input.provider,
          {
            id: existing.id,
            name: input.name,
            enabled: status === "archived" ? false : input.enabled,
            status,
            createdAt: existing.createdAt,
            updatedAt: dependencies.now(),
          },
          dependencies,
        ),
        input.relations ?? (existing.kind === "time.priority" ? existing.relations : undefined),
      );
      // Older editors send replacement default rules only. Existing tiers are already in UTC.
      if (config.kind === "time.priority" && existing.kind === "time.priority"
        && !("identityTiers" in input.provider) && existing.provider.identityTiers) {
        config.provider.identityTiers = existing.provider.identityTiers;
      }

      validatePricingConfig(config);
      await assertRelationGraphHolds(config, dependencies);
      return save("pricing_plan.updated", existing, config, input.staffId);
    },

    async archivePricingConfig(input) {
      const existing = await dependencies.pricingConfigs.findById(input.pricingConfigId);
      if (!existing) {
        throw new PrismDomainError("Pricing config not found.", "PRICING_CONFIG_NOT_FOUND");
      }
      // A plan something still bills through cannot go away: the resource or
      // the plan requiring it would fail for every player who scans.
      const requiredBy = (await dependencies.pricingConfigs.listAll())
        .filter((config) => config.id !== existing.id && (config.status ?? "active") !== "archived")
        .filter((config) => relationsOf(config).requires.includes(existing.id))
        .map((config) => `规则「${config.name}」`);
      const users = [...requiredBy, ...((await dependencies.planUsers?.(existing.id)) ?? [])];
      if (users.length) {
        throw new PrismDomainError(`${users.join("、")}仍在使用这条规则，请先改掉再归档。`, "PRICING_CONFIG_IN_USE");
      }
      const archived: PricingConfig = {
        ...existing,
        enabled: false,
        status: "archived",
        updatedAt: dependencies.now(),
      };
      return save("pricing_plan.archived", existing, archived, input.staffId);
    },

    async restorePricingConfig(input) {
      const existing = await dependencies.pricingConfigs.findById(input.pricingConfigId);
      if (!existing) {
        throw new PrismDomainError("Pricing config not found.", "PRICING_CONFIG_NOT_FOUND");
      }
      const restored: PricingConfig = {
        ...existing,
        enabled: false,
        status: "active",
        updatedAt: dependencies.now(),
      };
      return save("pricing_plan.restored", existing, restored, input.staffId);
    },

    async listPricingConfigs() {
      return dependencies.pricingConfigs.listAll();
    },

    async getPricingTimeline(input) {
      const config = await dependencies.pricingConfigs.findById(input.pricingConfigId);
      if (!config) {
        throw new PrismDomainError("Pricing config not found.", "PRICING_CONFIG_NOT_FOUND");
      }
      if (config.kind !== "time.priority") {
        throw new PrismDomainError("Pricing config does not have a time timeline.", "PRICING_CONFIG_TIMELINE_NOT_SUPPORTED");
      }
      return buildPriorityTimePricingTimeline({
        localDate: input.localDate,
        config: config.provider,
        displayTimeZone: await dependencies.getDefaultTimeZone?.(),
      });
    },

    async previewPricingTimeline(input) {
      if ("includedPricingConfigIds" in input.provider) {
        return buildTimeCapPricingTimeline({
          localDate: input.localDate,
          config: quantizePricingProvider(await withUtcCapClock(input.provider, dependencies, input.localDate)),
          displayTimeZone: input.displayTimeZone ?? await dependencies.getDefaultTimeZone?.() ?? input.provider.timeZone,
        });
      }
      return buildPriorityTimePricingTimeline({
        localDate: input.localDate,
        config: quantizePricingProvider(await withUtcPricingClock(input.provider, dependencies, input.localDate)),
        displayTimeZone: input.displayTimeZone ?? await dependencies.getDefaultTimeZone?.() ?? input.provider.timeZone,
      });
    },
  };
}

export type PricingConfigDraft = {
  id: string;
  kind: PricingConfigKind;
  name: string;
  enabled: boolean;
  status?: "active" | "archived";
  provider: PricingConfig["provider"];
  relations?: PricingConfigRelations;
};

/**
 * A plan as the editor sends it (clocks in the shop's zone, prices in yuan),
 * stored the way a save stores it: UTC clocks, whole cents, relations checked
 * against the kind. Used for plans held in a scheduled change, which are saved
 * later in one go. An archived plan is never enabled.
 */
export async function normalizePricingConfigDraft(
  draft: PricingConfigDraft,
  dependencies: Pick<StaffPricingServiceDependencies, "now"> & {
    existing?: PricingConfig | null;
    /** Read-only simulation may normalize historical schedules that still hold retired dateTimeRange periods. */
    allowLegacyDateTimeRange?: boolean;
  },
): Promise<PricingConfig> {
  const status = draft.status ?? "active";
  const now = dependencies.now();
  const provider = { ...draft.provider, id: draft.provider.id || draft.id } as PricingConfig["provider"];
  if (!dependencies.allowLegacyDateTimeRange) assertNoNewDateTimeRange(provider, dependencies.existing ?? null);
  const config = withRelations(
    await createPricingConfigForKind(
      draft.kind,
      provider,
      {
        id: draft.id,
        name: draft.name,
        enabled: status === "archived" ? false : draft.enabled,
        status,
        createdAt: dependencies.existing?.createdAt ?? now,
        updatedAt: now,
      },
      { ...dependencies, pricingConfigs: undefined as never, events: undefined as never, id: () => draft.id },
    ),
    draft.relations,
  );
  return config;
}

/**
 * A period with an absolute start and end (`dateTimeRange`) only comes from
 * imported plans; when a price list changes from a date on, that is a
 * scheduled change. A save may keep such a period exactly as stored, but not
 * add one or move its dates.
 */
export function assertNoNewDateTimeRange(provider: PricingConfig["provider"], existing: PricingConfig | null): void {
  if (!("rules" in provider)) return;
  const groups = (value: typeof provider): Array<{ id: string | null; rules: readonly (PriorityTimePricingRule | TimeCapPricingRule)[] }> => [
    { id: null, rules: value.rules },
    ...("identityTiers" in value && Array.isArray(value.identityTiers) ? value.identityTiers : []),
  ];
  const storedGroups = existing && "rules" in existing.provider ? groups(existing.provider) : [];
  for (const group of groups(provider)) {
    if (!Array.isArray(group?.rules)) continue; // The config validator reports malformed tiers.
    const stored = new Map(storedGroups.find(old => old.id === group.id)?.rules
      .filter(rule => rule.dateTimeRange)
      .map(rule => [rule.id, dateTimeRangeKey(rule.dateTimeRange!)]));
    for (const rule of group.rules) {
      if (rule?.dateTimeRange && stored.get(rule.id) !== dateTimeRangeKey(rule.dateTimeRange))
        throw new PrismDomainError(
          "时段不能再设置生效与结束时间，请用调价计划安排从某个时刻起生效的价目。",
          "PRICING_RULE_DATE_TIME_RANGE_RETIRED",
        );
    }
  }
}

type DateTimeRangeInput = { start: Date | string; end: Date | string };

function parseDateTimeRange(range: DateTimeRangeInput) {
  const start = new Date(range.start);
  const end = new Date(range.end);
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime())) {
    throw new PrismDomainError("请输入有效的时段开始与结束时间。", "INVALID_PRICING_RULE_TIME");
  }
  return { start, end };
}

function dateTimeRangeKey(range: DateTimeRangeInput): string {
  const { start, end } = parseDateTimeRange(range);
  return `${start.toISOString()}/${end.toISOString()}`;
}

function withRelations(config: PricingConfig, relations: PricingConfigRelations | undefined): PricingConfig {
  if (!relations) return config;
  if (config.kind !== "time.priority") {
    if (relations.requires.length === 0 && relations.conflicts.length === 0) return config;
    throw new PrismDomainError("只有计时方案可以设置依赖与互斥。", "PRICING_RELATION_UNSUPPORTED_KIND");
  }
  return { ...config, relations: { requires: [...relations.requires], conflicts: [...relations.conflicts] } };
}

/**
 * Rebuilds the shop's relation graph with this config in place. Self or unknown
 * references, cycles and contradictions are refused when saved, so a plan that
 * can never start never reaches a player.
 */
async function assertRelationGraphHolds(config: PricingConfig, dependencies: StaffPricingServiceDependencies): Promise<void> {
  const others = (await dependencies.pricingConfigs.listAll()).filter((candidate) => candidate.id !== config.id);
  buildPricingRelationGraph([...others, config]);
}

async function createPricingConfigForKind(
  kind: PricingConfigKind,
  provider: PricingConfig["provider"],
  base: Omit<PricingConfig, "kind" | "provider">,
  dependencies: StaffPricingServiceDependencies,
): Promise<PricingConfig> {
  if (kind !== "time.priority" && "identityTiers" in provider) {
    throw new PrismDomainError("只有按时计费方案可以设置身份档位。", "INVALID_PRICING_TIERS");
  }
  switch (kind) {
    case "time.priority":
      if (
        !("rules" in provider) ||
        "includedPricingConfigIds" in provider ||
        provider.rules.some((rule) => !("pricing" in rule))
      ) {
        throw new PrismDomainError("Time priority pricing requires time rules.", "INVALID_TIME_PRIORITY_PROVIDER");
      }
      const timeProvider = provider as Extract<PricingConfig, { kind: "time.priority" }>["provider"];
      const config = { ...base, kind, provider: timeProvider } as const;
      if (timeProvider.identityTiers !== undefined) validatePricingConfig(config);
      return { ...config, provider: quantizePricingProvider(await withUtcPricingClock(timeProvider, dependencies)) };
    case "time.cap":
      if (
        !("rules" in provider) ||
        provider.rules.some((rule) => "pricing" in rule || !("priceCap" in rule))
      ) {
        throw new PrismDomainError("封顶规则的每个时段只需要封顶金额，不能带单价。", "INVALID_TIME_CAP_PROVIDER");
      }
      // A cap across plans holds every time plan; it no longer names any.
      return {
        ...base,
        kind,
        provider: quantizePricingProvider(
          await withUtcCapClock(
            { ...(provider as Extract<PricingConfig, { kind: "time.cap" }>["provider"]), includedPricingConfigIds: [] },
            dependencies,
          ),
        ),
      };
    case "charge.fixed":
      if (!("amount" in provider)) {
        throw new PrismDomainError("Fixed charge pricing requires an amount.", "INVALID_FIXED_CHARGE_PROVIDER");
      }
      return {
        ...base,
        kind,
        provider: quantizePricingProvider(provider),
      };
  }
}

async function withUtcPricingClock(
  provider: Extract<PricingConfig, { kind: "time.priority" }>["provider"],
  dependencies: StaffPricingServiceDependencies,
  referenceDate = dependencies.now().toISOString().slice(0, 10),
): Promise<Extract<PricingConfig, { kind: "time.priority" }>["provider"]> {
  const { historyProviderId, ...editedProvider } = provider;
  const timeZone = provider.timeZone ?? "UTC";
  const convert = (rule: (typeof provider.rules)[number], sourceZone: string) => {
    const { historyRuleId, anchorAt, dateTimeRange, ...editedRule } = rule;
    return convertPricingRuleClock({
      ...editedRule,
      ...(dateTimeRange && { dateTimeRange: parseDateTimeRange(dateTimeRange) }),
    }, sourceZone, "UTC", referenceDate);
  };
  return {
    ...editedProvider,
    timeZone: "UTC",
    rules: provider.rules.map(rule => convert(rule, timeZone)),
    ...(provider.identityTiers && {
      identityTiers: provider.identityTiers.map(tier => ({
        ...tier, name: tier.name?.trim(), rules: tier.rules.map(rule => convert(rule, timeZone)),
      })),
    }),
  };
}

async function withUtcCapClock(
  provider: Extract<PricingConfig, { kind: "time.cap" }>["provider"],
  dependencies: StaffPricingServiceDependencies,
  referenceDate = dependencies.now().toISOString().slice(0, 10),
): Promise<Extract<PricingConfig, { kind: "time.cap" }>["provider"]> {
  const timeZone = provider.timeZone ?? "UTC";
  return {
    ...provider,
    timeZone: "UTC",
    rules: provider.rules.map(rule => {
      const { historyRuleId, anchorAt, ...editedRule } = rule;
      return convertPricingRuleClock(editedRule, timeZone, "UTC", referenceDate);
    }),
  };
}

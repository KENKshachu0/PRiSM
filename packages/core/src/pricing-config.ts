import type { IdentityPricingTier, PriorityTimePricingProviderConfig, PriorityTimePricingRule, TimeCapPricingProviderConfig } from "./pricing-time";
import { createPriorityTimePricingProvider } from "./pricing-time";
import { PrismDomainError } from "./errors";
import { centsOf, quantizeMoney } from "./money";
import type { Session } from "./session";
import type { PricingProvider } from "./settlement";

export type PricingConfigKind = "time.priority" | "time.cap" | "charge.fixed";

/**
 * How this plan runs alongside others: which plans must also be active, and
 * which may never be active at the same time. Stored with the immutable pricing
 * version; only `time.priority` plans may carry references (see
 * `pricing-relations.ts`).
 */
export type PricingConfigRelations = {
  requires: string[];
  conflicts: string[];
};

export type TimePriorityPricingConfig = {
  id: string;
  kind: "time.priority";
  name: string;
  enabled: boolean;
  status?: PricingConfigStatus;
  provider: PriorityTimePricingProviderConfig;
  relations?: PricingConfigRelations;
  createdAt: Date;
  updatedAt: Date;
};

export type FixedChargePricingProviderConfig = {
  id: string;
  label: string;
  amount: number;
};

export type FixedChargePricingConfig = {
  id: string;
  kind: "charge.fixed";
  name: string;
  enabled: boolean;
  status?: PricingConfigStatus;
  provider: FixedChargePricingProviderConfig;
  createdAt: Date;
  updatedAt: Date;
};

export type TimeCapPricingConfig = {
  id: string;
  kind: "time.cap";
  name: string;
  enabled: boolean;
  status?: PricingConfigStatus;
  provider: TimeCapPricingProviderConfig;
  createdAt: Date;
  updatedAt: Date;
};

export type PricingConfig = (TimePriorityPricingConfig | TimeCapPricingConfig | FixedChargePricingConfig) & { versionId?: string; version?: number };

export type PricingRelease = { id: string; timeZone: string; configs: PricingConfig[] };

export type PricingConfigStatus = "active" | "archived";

/** Used at session start; null selects the plan's default rules. */
export function selectPricingTierId(provider: PriorityTimePricingProviderConfig, identityGroupIds: ReadonlySet<string>): string | null {
  return provider.identityTiers?.find(tier => tier.identityGroupIds.some(id => identityGroupIds.has(id)))?.id ?? null;
}

/** The one schedule a player sees and is billed for. Never expose the other tiers. */
export function resolveEffectivePricing(
  config: Extract<PricingConfig, { kind: "time.priority" }>,
  tierId: string | null,
): typeof config {
  const { identityTiers, ...provider } = config.provider;
  if (!identityTiers && tierId === null) return config;
  const rules = tierId === null ? provider.rules : identityTiers?.find(tier => tier.id === tierId)?.rules;
  if (!rules) throw new PrismDomainError("The pricing tier is missing from this plan version.", "PRICING_TIER_NOT_FOUND");
  return { ...config, provider: { ...provider, rules } };
}

/** The persisted selection. Old sessions use the plan version's default rules. */
export function lockedPricingTierId(session: Session, config: PricingConfig): string | null {
  const tier = session.metadata?.pricingTierId;
  const version = session.metadata?.pricingTierVersionId;
  if (version !== undefined && version !== config.versionId) {
    throw new PrismDomainError("The session pricing tier belongs to a different version.", "PRICING_TIER_VERSION_MISMATCH");
  }
  if (tier == null) return null;
  if (typeof tier !== "string" || config.kind !== "time.priority") {
    throw new PrismDomainError("The session pricing tier is invalid.", "PRICING_TIER_NOT_FOUND");
  }
  return tier;
}

export function pricingTierName(provider: PriorityTimePricingProviderConfig, tierId: string | null): string | undefined {
  return provider.identityTiers?.find(tier => tier.id === tierId)?.name;
}

/**
 * Snaps every monetary field of a pricing provider to whole cents.
 *
 * Pricing values are the *basis* of every later charge: a `unitPrice` such as
 * `0.1` or `6.6` has no exact binary representation, and a single such value
 * makes every downstream product, cap and deduction carry error. Quantising here
 * — once, at the write boundary, before the config is validated and persisted —
 * keeps the whole charging pipeline working with values that are exact in the
 * sense that matters (a whole number of cents).
 *
 * Time fields (`unitMinutes`, `roundGraceMinutes`) are deliberately untouched:
 * minutes are counts, not money.
 */
export function quantizePricingProvider(
  provider: PriorityTimePricingProviderConfig,
): PriorityTimePricingProviderConfig;
export function quantizePricingProvider(
  provider: TimeCapPricingProviderConfig,
): TimeCapPricingProviderConfig;
export function quantizePricingProvider(
  provider: FixedChargePricingProviderConfig,
): FixedChargePricingProviderConfig;
export function quantizePricingProvider(
  provider: PricingConfig["provider"],
): PricingConfig["provider"] {
  if ("amount" in provider) {
    assertNonNegativePrice(provider.amount);
    return { ...provider, amount: quantizeMoney(provider.amount) };
  }

  // A cap's periods state only a cap amount; a time plan's state a price. The
  // stored `includedPricingConfigIds` no longer names plans (a cap holds every
  // time plan), so the periods are what tells the two apart.
  if (provider.rules.some((rule) => !("pricing" in rule))) {
    const cap = provider as TimeCapPricingProviderConfig;
    for (const rule of cap.rules) assertNonNegativePrice(rule.priceCap);
    return {
      ...cap,
      rules: cap.rules.map((rule) => ({ ...rule, priceCap: quantizeMoney(rule.priceCap) })),
      paidHistory: cap.paidHistory,
    };
  }

  const time = provider as PriorityTimePricingProviderConfig;
  return {
    ...time,
    rules: time.rules.map(quantizeTimeRule),
    ...(time.identityTiers && {
      identityTiers: time.identityTiers.map(tier => ({ ...tier, rules: tier.rules.map(quantizeTimeRule) })),
    }),
    paidHistory: provider.paidHistory,
  };
}

function quantizeTimeRule(rule: PriorityTimePricingRule): PriorityTimePricingRule {
  // Negative unit prices express a stacking discount; caps are non-negative.
  assertFinitePrice(rule.pricing.unitPrice);
  assertNonNegativePrice(rule.pricing.priceCap);
  return {
    ...rule,
    pricing: {
      ...rule.pricing,
      unitPrice: quantizeMoney(rule.pricing.unitPrice),
      priceCap: quantizeMoney(rule.pricing.priceCap),
    },
  };
}

function assertNonNegativePrice(value: number): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new PrismDomainError("Price must be a non-negative finite number.", "INVALID_PRICING_AMOUNT");
  }
}

/** A negative value is allowed here; only non-numbers are rejected. */
function assertFinitePrice(value: number): void {
  if (!Number.isFinite(value)) {
    throw new PrismDomainError("Price must be a finite number.", "INVALID_PRICING_AMOUNT");
  }
}

export function createPricingProviderFromConfig(config: PricingConfig): PricingProvider {
  switch (config.kind) {
    case "time.priority":
      return createPriorityTimePricingProvider({
        ...config.provider,
        pricingConfigId: config.id,
        name: config.name,
      });
    case "time.cap":
      throw new PrismDomainError(
        "Global cap pricing configs do not create charge providers.",
        "TIME_CAP_CONFIG_IS_NOT_PRICING_PROVIDER",
      );
    case "charge.fixed":
      return createFixedChargePricingProvider(config.provider);
  }
}

function validTierRule(rule: PriorityTimePricingRule): boolean {
  if (!rule?.pricing || typeof rule.id !== "string" || !rule.id.trim() || typeof rule.label !== "string" || !rule.label.trim()) return false;
  const { pricing, timeRange, dateTimeRange, weekdays, specificDates, status } = rule;
  if (status !== undefined && status !== "active" && status !== "archived") return false;
  if (!Number.isSafeInteger(rule.priority) || !Number.isSafeInteger(pricing.unitMinutes) || pricing.unitMinutes <= 0
    || !Number.isSafeInteger(pricing.roundGraceMinutes) || pricing.roundGraceMinutes < 0) return false;
  if (!timeRange && !dateTimeRange) return false;
  const clock = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
  if (timeRange && (typeof timeRange.start !== "string" || typeof timeRange.end !== "string"
    || !clock.test(timeRange.start) || !clock.test(timeRange.end))) return false;
  if (dateTimeRange && !(new Date(dateTimeRange.start) < new Date(dateTimeRange.end))) return false;
  if (weekdays !== undefined && (!Array.isArray(weekdays) || weekdays.some(day => !Number.isInteger(day) || day < 0 || day > 6))) return false;
  return specificDates === undefined || (Array.isArray(specificDates) && specificDates.every(day =>
    typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day) && validCalendarDate(day)));
}

export function validatePricingConfig(config: PricingConfig): void {
  if (config.kind !== "time.priority" && "identityTiers" in config.provider) {
    throw new PrismDomainError("Only time plans can have pricing tiers.", "INVALID_PRICING_TIERS");
  }
  if (config.kind === "time.priority" && config.provider.identityTiers !== undefined) {
    if (!Array.isArray(config.provider.identityTiers) || config.provider.identityTiers.length > 50) {
      throw new PrismDomainError("A plan may have up to 50 pricing tiers.", "INVALID_PRICING_TIERS");
    }
    const ids = new Set<string>();
    for (const tier of config.provider.identityTiers as readonly IdentityPricingTier[]) {
      if (!tier || typeof tier.id !== "string" || !tier.id.trim() || tier.id.length > 64 || ids.has(tier.id)) {
        throw new PrismDomainError("Pricing tier IDs must be non-empty and unique within a plan.", "INVALID_PRICING_TIER_ID");
      }
      ids.add(tier.id);
      if (tier.name !== undefined && (typeof tier.name !== "string" || !tier.name.trim() || tier.name.length > 80)) {
        throw new PrismDomainError("Pricing tier names must be 1–80 characters.", "INVALID_PRICING_TIER_NAME");
      }
      const groups = tier.identityGroupIds;
      if (!Array.isArray(groups) || !groups.length || groups.length > 50 || groups.some(id => typeof id !== "string" || !id.trim()) || new Set(groups).size !== groups.length) {
        throw new PrismDomainError("A pricing tier requires distinct identity group IDs.", "INVALID_PRICING_TIER_GROUPS");
      }
      if (!Array.isArray(tier.rules) || tier.rules.length > 100 || !tier.rules.every(validTierRule)
        || new Set(tier.rules.map((rule: PriorityTimePricingRule) => rule.id)).size !== tier.rules.length) {
        throw new PrismDomainError("A pricing tier requires valid time rules.", "INVALID_PRICING_TIER_RULES");
      }
      for (const rule of tier.rules) {
        assertFinitePrice(rule.pricing.unitPrice);
        assertNonNegativePrice(rule.pricing.priceCap);
      }
      if (config.enabled && !hasActiveTimeRule(tier.rules)) {
        throw new PrismDomainError("Each tier in an enabled plan requires an active time rule.", "PRICING_TIER_REQUIRES_ACTIVE_TIME_RULE");
      }
    }
  }
  if (!config.enabled) return;

  switch (config.kind) {
    case "time.priority":
      if (!hasActiveTimeRule(config.provider.rules)) {
        throw new PrismDomainError(
          "Enabled time priority pricing config requires at least one active time rule.",
          "PRICING_CONFIG_REQUIRES_ACTIVE_TIME_RULE",
        );
      }
      return;
    case "time.cap":
      if (!hasActiveTimeRule(config.provider.rules)) {
        throw new PrismDomainError(
          "Enabled global cap pricing config requires at least one active cap rule.",
          "TIME_CAP_REQUIRES_ACTIVE_RULE",
        );
      }
      for (const rule of config.provider.rules) {
        if ((rule.status ?? "active") !== "active") continue;
        if (!Number.isFinite(rule.priceCap) || rule.priceCap < 0) {
          throw new PrismDomainError(
            "Global cap price must be a non-negative finite number.",
            "INVALID_TIME_CAP_PRICE",
          );
        }
      }
      return;
    case "charge.fixed":
      if (!Number.isFinite(config.provider.amount) || config.provider.amount < 0) {
        throw new PrismDomainError(
          "Fixed charge pricing amount must be a non-negative finite number.",
          "INVALID_FIXED_CHARGE_AMOUNT",
        );
      }
      return;
  }
}

function createFixedChargePricingProvider(config: FixedChargePricingProviderConfig): PricingProvider {
  return {
    id: config.id,
    quote(context) {
      return [
        {
          id: `${context.session.id}:${config.id}`,
          source: config.id,
          label: config.label,
          amount: centsOf(config.amount),
        },
      ];
    },
  };
}

function validCalendarDate(day: string): boolean {
  const date = new Date(day + "T00:00:00.000Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day;
}

function hasActiveTimeRule(rules: readonly { status?: PricingConfigStatus; timeRange?: unknown; dateTimeRange?: unknown }[]): boolean {
  return rules.some((rule) => (rule.status ?? "active") === "active" && (!!rule.timeRange || !!rule.dateTimeRange));
}

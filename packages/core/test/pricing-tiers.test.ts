import { describe, expect, it } from "bun:test";
import {
  centsOf, createPricingProviderFromConfig, quantizePricingProvider, resolveEffectivePricing, selectPricingTierId,
  validatePricingConfig, type IdentityPricingTier, type PriorityTimePricingRule, type TimePriorityPricingConfig,
} from "../src/index";

const start = new Date("2026-12-08T08:00:00Z");
const end = new Date("2026-12-08T09:00:00Z");
function hourly(id: string, unitPrice: number): PriorityTimePricingRule {
  return { id, label: id, priority: 0, timeRange: { start: "00:00", end: "00:00" },
    pricing: { unitMinutes: 60, unitPrice, roundGraceMinutes: 0, priceCap: 100 } };
}
const member = { id: "member", identityGroupIds: ["monthly", "annual"], rules: [hourly("member-hour", 12)] };
const staff = { id: "staff", identityGroupIds: ["employee"], rules: [hourly("staff-hour", 0)] };
function plan(identityTiers?: IdentityPricingTier[]): TimePriorityPricingConfig {
  return { id: "arcade", name: "Arcade", kind: "time.priority", enabled: true, createdAt: start, updatedAt: start,
    provider: { id: "hourly", timeZone: "UTC", rules: [hourly("ordinary-hour", 20)], ...(identityTiers && { identityTiers }) } };
}

describe("time plan identity tiers", () => {
  it("uses the first matching tier, matches any group in it, and falls back to the ordinary rules", () => {
    const config = plan([staff, member]);
    const { provider } = config;
    expect(selectPricingTierId(provider, new Set(["annual", "employee"]))).toBe("staff");
    expect(selectPricingTierId(provider, new Set(["annual"]))).toBe("member");
    expect(selectPricingTierId(provider, new Set(["visitor"]))).toBeNull();
    expect(selectPricingTierId(plan().provider, new Set(["monthly"]))).toBeNull();
    expect(resolveEffectivePricing(config, null).provider.rules).toBe(provider.rules);
    expect(() => resolveEffectivePricing(config, "removed")).toThrow("missing from this plan version");
  });

  for (const [group, price] of [["visitor", 20], ["monthly", 12], ["employee", 0]] as const) {
    it(`quotes one hour for ${group} at ${price} using the recorded tier`, async () => {
      const config = plan([staff, member]);
      const groups = new Set<string>([group]);
      const tierId = selectPricingTierId(config.provider, groups);
      groups.clear();
      const effective = resolveEffectivePricing(config, tierId);
      expect(effective.provider.identityTiers).toBeUndefined();
      const provider = createPricingProviderFromConfig(effective);
      const items = await provider.quote({ session: { id: "s", playerId: "p", pricingConfigId: config.id,
        startedAt: start, endedAt: end, status: "closed" }, now: end, assetHoldings: [] });
      expect(items.reduce((sum, item) => sum + item.amount, 0)).toBe(centsOf(price));
    });
  }

  it("quantizes tier prices by the same rule as ordinary prices", () => {
    const rule = hourly("fractional", 6.678);
    const provider = quantizePricingProvider(plan([{ ...member, rules: [rule] }]).provider);
    expect(provider.identityTiers![0]!.rules[0]!.pricing.unitPrice).toBe(6.68);
    expect(rule.pricing.unitPrice).toBe(6.678);
  });

  it("rejects ambiguous tier IDs, empty or repeated groups, and unusable rule sets", () => {
    for (const tiers of [[member, member], [{ ...member, id: "" }], [{ ...member, identityGroupIds: [] }],
      [{ ...member, identityGroupIds: ["a", "a"] }], [{ ...member, rules: [] }]]) {
      expect(() => validatePricingConfig(plan(tiers))).toThrow();
    }
    expect(() => validatePricingConfig(plan([staff, member]))).not.toThrow();
  });
});

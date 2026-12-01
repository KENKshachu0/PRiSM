import type { PricingEffect, PricingEffectRepository, ShopEventStore } from "@prism/core";
import { PrismDomainError, quantizeMoney } from "@prism/core";
import { commitSetupEdit, unchanged } from "./config-commit";

export type StaffPricingEffectServiceDependencies = {
  pricingEffects: PricingEffectRepository;
  events: ShopEventStore;
  id: () => string;
};

export type StaffSavePricingEffectInput = Omit<PricingEffect, "id" | "status"> & {
  id?: string;
  status?: PricingEffect["status"];
  /** Who asked, for the event. */
  staffId?: string | null;
};

export type StaffPricingEffectService = {
  savePricingEffect(input: StaffSavePricingEffectInput): Promise<PricingEffect>;
  archivePricingEffect(input: { effectId: string; staffId?: string | null }): Promise<PricingEffect>;
  restorePricingEffect(input: { effectId: string; staffId?: string | null }): Promise<PricingEffect>;
  listPricingEffects(): Promise<PricingEffect[]>;
};

export function createStaffPricingEffectService(
  dependencies: StaffPricingEffectServiceDependencies,
): StaffPricingEffectService {
  async function save(event: string, before: PricingEffect | null, after: PricingEffect, staffId?: string | null) {
    if (!before || !unchanged(before, after)) {
      await commitSetupEdit(dependencies, { name: event, title: after.name, staffId }, { kind: "pricing_effect", before, after });
    }
    return after;
  }

  return {
    async savePricingEffect(input) {
      const existing = input.id ? await dependencies.pricingEffects.findById(input.id) : null;
      if ((existing?.status ?? "active") === "archived") {
        throw new PrismDomainError("Pricing effect has been archived.", "PRICING_EFFECT_ARCHIVED");
      }
      const effect: PricingEffect = {
        id: input.id ?? dependencies.id(),
        name: input.name,
        type: input.type,
        scope: input.scope,
        value: input.value === null ? null : quantizeMoney(input.value),
        consumable: input.consumable,
        limitPerDay: input.limitPerDay,
        activeAt: input.activeAt ?? null,
        expiresAt: input.expiresAt ?? null,
        status: input.status ?? "active",
        config: input.config && typeof input.config.minSubtotal === "number"
          ? { ...input.config, minSubtotal: quantizeMoney(input.config.minSubtotal) }
          : input.config,
      };

      return save(existing ? "pricing_effect.updated" : "pricing_effect.created", existing, effect, input.staffId);
    },

    async archivePricingEffect(input) {
      const existing = await dependencies.pricingEffects.findById(input.effectId);
      if (!existing) {
        throw new PrismDomainError("Pricing effect not found.", "PRICING_EFFECT_NOT_FOUND");
      }
      const archived: PricingEffect = { ...existing, status: "archived" };
      return save("pricing_effect.archived", existing, archived, input.staffId);
    },

    async restorePricingEffect(input) {
      const existing = await dependencies.pricingEffects.findById(input.effectId);
      if (!existing) {
        throw new PrismDomainError("Pricing effect not found.", "PRICING_EFFECT_NOT_FOUND");
      }
      const restored: PricingEffect = { ...existing, status: "active" };
      return save("pricing_effect.restored", existing, restored, input.staffId);
    },

    async listPricingEffects() {
      return dependencies.pricingEffects.listAll();
    },
  };
}

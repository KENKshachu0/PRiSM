import { PrismDomainError } from "@prism/core";
import type { AssetDefinition, AssetDefinitionRepository, PricingEffectRepository, ShopEventStore } from "@prism/core";
import { commitSetupEdit, unchanged } from "./config-commit";

/** Who asked, for the event. */
type Asked = { staffId?: string | null };

export type StaffSaveAssetDefinitionInput = AssetDefinition & Asked;

export type StaffAssetDefinitionServiceDependencies = {
  assetDefinitions: AssetDefinitionRepository;
  pricingEffects?: PricingEffectRepository;
  events: ShopEventStore;
  now?: () => Date;
};

export type StaffAssetDefinitionService = {
  saveAssetDefinition(input: StaffSaveAssetDefinitionInput): Promise<AssetDefinition>;
  archiveAssetDefinition(input: Asked & { type: string; code: string }): Promise<AssetDefinition>;
  restoreAssetDefinition(input: Asked & { type: string; code: string }): Promise<AssetDefinition>;
  listAssetDefinitions(): Promise<AssetDefinition[]>;
};

export function createStaffAssetDefinitionService(
  dependencies: StaffAssetDefinitionServiceDependencies,
): StaffAssetDefinitionService {
  async function save(event: string, before: AssetDefinition | null, after: AssetDefinition, staffId?: string | null) {
    // The billing effect read along with a definition is not part of it.
    if (!before || !unchanged(before, after, ["pricingEffect"])) {
      await commitSetupEdit(dependencies, { name: event, title: after.name, staffId }, { kind: "asset_definition", before, after });
    }
    return after;
  }

  return {
    async saveAssetDefinition(input) {
      const existing = await dependencies.assetDefinitions.findByCode(input.type, input.code);
      if ((existing?.status ?? "active") === "archived") {
        throw new PrismDomainError("Asset definition has been archived.", "ASSET_DEFINITION_ARCHIVED");
      }
      if (input.pricingEffectId && dependencies.pricingEffects) {
        const effect = await dependencies.pricingEffects.findById(input.pricingEffectId);
        if (!effect) {
          throw new PrismDomainError("Pricing effect not found.", "PRICING_EFFECT_NOT_FOUND");
        }
        if (effect.status === "archived") {
          throw new PrismDomainError("Pricing effect has been archived.", "PRICING_EFFECT_ARCHIVED");
        }
      }
      const definition: AssetDefinition = {
        type: input.type,
        code: input.code,
        name: input.name,
        stackable: input.stackable,
        status: input.status ?? "active",
        ...(input.pricingEffectId !== undefined ? { pricingEffectId: input.pricingEffectId } : {}),
        ...(input.pricingEffect !== undefined ? { pricingEffect: input.pricingEffect } : {}),
        ...(input.activeAt !== undefined ? { activeAt: input.activeAt } : {}),
        ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
        metadata: input.metadata,
      };

      return save(existing ? "asset_definition.updated" : "asset_definition.created", existing, definition, input.staffId);
    },

    async archiveAssetDefinition(input) {
      const existing = await dependencies.assetDefinitions.findByCode(input.type, input.code);
      if (!existing) {
        throw new PrismDomainError("Asset definition not found.", "ASSET_DEFINITION_NOT_FOUND");
      }
      if (existing.metadata?.system === true) {
        throw new PrismDomainError(
          "System asset definitions cannot be archived.",
          "SYSTEM_ASSET_DEFINITION_CANNOT_BE_ARCHIVED",
        );
      }
      const archived: AssetDefinition = {
        ...existing,
        status: "archived",
      };
      return save("asset_definition.archived", existing, archived, input.staffId);
    },

    async restoreAssetDefinition(input) {
      const existing = await dependencies.assetDefinitions.findByCode(input.type, input.code);
      if (!existing) {
        throw new PrismDomainError("Asset definition not found.", "ASSET_DEFINITION_NOT_FOUND");
      }
      const restored: AssetDefinition = {
        ...existing,
        status: "active",
      };
      return save("asset_definition.restored", existing, restored, input.staffId);
    },

    async listAssetDefinitions() {
      return dependencies.assetDefinitions.listAll();
    },
  };
}

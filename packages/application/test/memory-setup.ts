import type { AssetDefinition, EventEffect, Present, PricingConfig, PricingEffect, RedeemCode, ShopEvent, ShopEventStore } from "@prism/core";

type Writes = {
  pricingPlan?(value: PricingConfig): unknown;
  pricingEffect?(value: PricingEffect): unknown;
  assetDefinition?(value: AssetDefinition): unknown;
  present?(value: Present): unknown;
  redeemCode?(value: RedeemCode): unknown;
  appSetting?(key: string, value: unknown): unknown;
};

/** An event store that carries edits of a shop's setup into in-memory repositories, keeping what was committed. */
export function setupEvents(writes: Writes): ShopEventStore & { committed: ShopEvent[] } {
  const committed: ShopEvent[] = [];
  const write = async <T>(into: ((value: T) => unknown) | undefined, value: T) => {
    if (!into) throw new Error("This test keeps nowhere for that edit.");
    await into(value);
  };
  return {
    committed,
    async commit(event: ShopEvent, effects: readonly EventEffect[]) {
      for (const effect of effects) {
        if (effect.kind === "pricing_plan") await write(writes.pricingPlan, effect.after);
        else if (effect.kind === "pricing_effect") await write(writes.pricingEffect, effect.after);
        else if (effect.kind === "asset_definition") await write(writes.assetDefinition, effect.after);
        else if (effect.kind === "present") await write(writes.present, effect.after);
        else if (effect.kind === "redeem_code") await write(writes.redeemCode, effect.after);
        else if (effect.kind === "redeem_codes") for (const code of effect.codes) await write(writes.redeemCode, code);
        else if (effect.kind === "app_setting") {
          if (!writes.appSetting) throw new Error("This test keeps nowhere for settings.");
          await writes.appSetting(effect.key, effect.after);
        }
        else throw new Error(`Not an edit of the shop's setup: ${effect.kind}`);
      }
      committed.push(event);
      return event as never;
    },
  };
}

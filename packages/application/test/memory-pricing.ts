import type { EventEffect, PricingConfig, PricingEffect, ShopEvent, ShopEventStore } from "@prism/core";

/** An event store that carries pricing edits into in-memory repositories, keeping what was committed. */
export function pricingEvents(repository: { save(value: never): Promise<void> }): ShopEventStore & { committed: ShopEvent[] } {
  const committed: ShopEvent[] = [];
  return {
    committed,
    async commit(event: ShopEvent, effects: readonly EventEffect[]) {
      committed.push(event);
      for (const effect of effects) {
        if (effect.kind !== "pricing_plan" && effect.kind !== "pricing_effect") throw new Error(`Not a pricing edit: ${effect.kind}`);
        await repository.save(effect.after as PricingConfig & PricingEffect as never);
      }
      return event as never;
    },
  };
}

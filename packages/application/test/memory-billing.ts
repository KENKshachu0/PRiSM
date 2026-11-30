import type {
  PlayerCheckout,
  PricingCapHistoryEntry,
  PricingHistoryEntry,
  Session,
  SessionTransitionWrite,
  SettlementRecord,
  ShopEventStore,
} from "@prism/core";

/** The in-memory stores a visit or a bill lands in; a test gives the ones it looks at. */
export type BillingMemory = {
  sessions?: {
    findById(sessionId: string): Promise<Session | null>;
    save?(session: Session): Promise<void>;
    /** Where a double keeps the database's guards on what may start. */
    applyTransition?(write: SessionTransitionWrite): Promise<void>;
  };
  settlements?: { saveCheckout?(checkout: PlayerCheckout, records: readonly SettlementRecord[]): Promise<void> };
  pricingHistory?: { appendEntries?(entries: readonly PricingHistoryEntry[]): Promise<void> };
  pricingCapHistory?: { appendEntries?(entries: readonly PricingCapHistoryEntry[]): Promise<void> };
};

/** `store`, with the visit and bill effects of what it commits applied to the stores in memory. */
export const recording = (store: ShopEventStore, memory: object): ShopEventStore => ({
  async commit(event, effects) {
    const { sessions, settlements, pricingHistory, pricingCapHistory } = memory as BillingMemory;
    // A refused start refuses the whole commit, so it is tried before anything is kept.
    for (const effect of effects) {
      if (effect.kind !== "visit" || !sessions) continue;
      if (sessions.applyTransition) await sessions.applyTransition({ close: effect.close ?? [], create: effect.open ?? [] });
      else {
        for (const session of effect.close ?? []) {
          if ((await sessions.findById(session.id))?.status !== "closed") await sessions.save!({ ...session });
        }
        for (const session of effect.open ?? []) await sessions.save!({ ...session });
      }
      for (const session of effect.pay ?? []) await sessions.save!({ ...session, status: "closed", paymentStatus: "paid" });
    }
    const written = await store.commit(event, effects);
    for (const effect of effects) {
      if (effect.kind !== "bill") continue;
      await settlements?.saveCheckout?.(effect.checkout, effect.settlements);
      await pricingHistory?.appendEntries?.(effect.pricingHistory);
      await pricingCapHistory?.appendEntries?.(effect.pricingCapHistory);
    }
    return written;
  },
});

import type {
  AssetHolding,
  AssetLedgerEntry,
  AssetRepository,
  DeviceEvent,
  EventEffect,
  Player,
  PresentClaim,
  ShopEvent,
  ShopEventStore,
} from "@prism/core";

/** One player's holdings in memory, moved by the effects of the events committed to it. */
export class MemoryAssetRepository implements AssetRepository, ShopEventStore {
  savedHoldings: AssetHolding[][] = [];
  /** What the asset effects said had changed, in commit order. */
  ledgerEntries: AssetLedgerEntry[] = [];
  events: ShopEvent[] = [];
  private readonly others: {
    claim?: (claim: PresentClaim) => Promise<void>;
    player?: (player: Player) => Promise<void>;
    playerDelete?: (playerId: string) => Promise<void>;
  } = {};

  constructor(private readonly holdings: AssetHolding[] = []) {}

  async listAssetHoldings(): Promise<AssetHolding[]> {
    return this.holdings.map((holding) => ({ ...holding }));
  }

  /** Where the effects that are not about assets go. */
  alsoApplying(others: MemoryAssetRepository["others"]): this {
    Object.assign(this.others, others);
    return this;
  }

  async commit(event: ShopEvent, effects: readonly EventEffect[]): Promise<DeviceEvent> {
    if (this.events.some((committed) => committed.id === event.id)) throw new Error(`Event ${event.id} was committed already`);
    this.events.push({ ...event });
    for (const effect of effects) {
      if (effect.kind === "claim") await this.others.claim?.(effect.claim);
      if (effect.kind === "player") await this.others.player?.(effect.player);
      if (effect.kind === "player_delete") await this.others.playerDelete?.(event.playerId!);
      if (effect.kind !== "asset") continue;
      const next = this.holdings
        .filter((holding) => !holding.id || !effect.holdings.deleteIds.includes(holding.id))
        .map((holding) => ({ ...holding }));
      for (const holding of effect.holdings.upserts) {
        const index = next.findIndex((existing) => existing.id === holding.id);
        if (index >= 0) next[index] = { ...holding };
        else next.push({ ...holding });
      }
      this.holdings.splice(0, this.holdings.length, ...next);
      this.savedHoldings.push(next.map((holding) => ({ ...holding })));
      this.ledgerEntries.push(...effect.changes.map((change) => ({ ...change })));
    }
    return {} as DeviceEvent;
  }
}

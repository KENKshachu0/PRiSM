import { centsOf as moneyFixture, centsOfInteger as integerFixture } from "@prism/core";
import { centsOf, yuanOf } from "@prism/core";
import { describe, expect, it } from "bun:test";
import type {
  AssetHolding,
  AssetRepository,
  DeviceEvent,
  EventEffect,
  EventEffectRecord,
  ShopEvent,
  ShopEventStore,
  Present,
  RedeemCode,
  RedeemRecord,
  RedeemRepository,
  SessionRepository,
  SettlementRecord,
  SettlementRepository,
  Session,
} from "../src/index";

class InMemorySessionRepository implements SessionRepository {
  private sessions: Session[] = [];

  async findActiveByPlayerId(playerId: string): Promise<Session[]> {
    return this.sessions
      .filter((session) => session.playerId === playerId && session.status === "active")
      .map((session) => ({ ...session }));
  }

  async findById(sessionId: string): Promise<Session | null> {
    const session = this.sessions.find((item) => item.id === sessionId);
    return session ? { ...session } : null;
  }

  async findUnpaidClosedByPlayerId(playerId: string): Promise<Session[]> {
    return this.sessions
      .filter((session) => session.playerId === playerId && session.status === "closed" && session.paymentStatus !== "paid")
      .map((session) => ({ ...session }));
  }

  async save(session: Session): Promise<void> {
    const index = this.sessions.findIndex((existing) => existing.id === session.id);
    if (index === -1) {
      this.sessions.push({ ...session });
      return;
    }
    this.sessions[index] = { ...session };
  }
}

class InMemoryAssetRepository implements AssetRepository, ShopEventStore {
  private assets = new Map<string, AssetHolding[]>();
  readonly events: DeviceEvent[] = [];

  constructor(private readonly redeems?: { records: RedeemRecord[] }) {}

  async listAssetHoldings(playerId: string): Promise<AssetHolding[]> {
    return this.assets.get(playerId)?.map((holding) => ({ ...holding })) ?? [];
  }

  async commit(event: ShopEvent, effects: readonly EventEffect[]): Promise<DeviceEvent> {
    const records: EventEffectRecord[] = [];
    for (const effect of effects) {
      if (effect.kind === "redemption") {
        this.redeems?.records.push(effect.record);
        records.push({ kind: "redemption", codeId: effect.record.codeId, presentId: effect.record.presentId });
      }
      if (effect.kind !== "asset") continue;
      const next = (this.assets.get(event.playerId) ?? [])
        .filter((holding) => !holding.id || !effect.holdings.deleteIds.includes(holding.id))
        .map((holding) => ({ ...holding }));
      for (const holding of effect.holdings.upserts) {
        const index = next.findIndex((existing) => existing.id === holding.id);
        if (index >= 0) next[index] = { ...holding };
        else next.push({ ...holding });
      }
      this.assets.set(event.playerId, next);
      records.push(...effect.changes.map(({ assetType, assetCode, delta, reason }) => ({ kind: "asset" as const, assetType, assetCode, delta, reason })));
    }
    const written: DeviceEvent = {
      id: event.id, deviceId: null, capability: "shop", kind: "signal", name: event.name, operationId: null, parentOperationId: null,
      origin: "platform", playerId: event.playerId, staffId: null, payload: event.payload, occurredAt: event.occurredAt, effects: records,
    };
    this.events.push(written);
    return written;
  }
}

class InMemoryRedeemRepository implements RedeemRepository {
  records: RedeemRecord[] = [];

  async findRedeemCodeByCode() {
    return null;
  }

  async findRedeemCodeById() {
    return null;
  }

  async findPresentById() {
    return null;
  }

  async savePresent(_present: Present): Promise<void> {}

  async listPresents(): Promise<Present[]> {
    return [];
  }

  async saveRedeemCode(_code: RedeemCode): Promise<void> {}

  async listRedeemCodes(): Promise<RedeemCode[]> {
    return [];
  }

  async listRedeemRecords(): Promise<RedeemRecord[]> {
    return this.records;
  }

  async countRedeemCodeUses(codeId: string): Promise<number> {
    return this.records.filter((record) => record.codeId === codeId).length;
  }

  async getRedemptionCounts(codeId: string, playerId: string, presentId: string) {
    return {
      codeUses: this.records.filter((record) => record.codeId === codeId).length,
      playerPresentUses: this.records.filter((record) => record.playerId === playerId && record.presentId === presentId).length,
    };
  }

  async hasPlayerRedeemedPresent(playerId: string, presentId: string): Promise<boolean> {
    return this.records.some((record) => record.playerId === playerId && record.presentId === presentId);
  }

}

class InMemorySettlementRepository implements SettlementRepository {
  private settlements = new Map<string, SettlementRecord>();

  async saveSettlement(record: SettlementRecord): Promise<void> {
    this.settlements.set(record.settlement.sessionId, record);
  }

  async saveCheckout(
    _checkout: Parameters<SettlementRepository["saveCheckout"]>[0],
    records: readonly SettlementRecord[],
  ): Promise<void> {
    for (const record of records) await this.saveSettlement(record);
  }

  async findSettlementBySessionId(sessionId: string): Promise<SettlementRecord | null> {
    return this.settlements.get(sessionId) ?? null;
  }

  async listPastAppliedAdjustmentsByPlayerId(playerId: string): Promise<any[]> {
    return [];
  }
}

describe("storage ports", () => {
  it("keeps persistence as explicit repository contracts outside domain behavior", async () => {
    const sessions: SessionRepository = new InMemorySessionRepository();
    const redeems = new InMemoryRedeemRepository();
    const assets = new InMemoryAssetRepository(redeems);
    const settlements: SettlementRepository = new InMemorySettlementRepository();

    await sessions.save({
      id: "session-1",
      playerId: "player-1",
      startedAt: new Date("2026-06-07T10:00:00.000Z"),
      status: "active",
    });
    await assets.commit({
      id: "event-1", name: "gift.redeemed", playerId: "player-1",
      occurredAt: new Date("2026-06-07T10:00:00.000Z"), payload: { presentName: "Welcome" },
    }, [
      {
        kind: "asset",
        holdings: { upserts: [{ id: "holding-1", assetType: "currency", assetCode: "paid", quantity: centsOf(100) }], deleteIds: [] },
        changes: [{ assetType: "currency", assetCode: "paid", delta: centsOf(100), reason: "gift.redeem", refId: "code-1" }],
      },
      { kind: "redemption", record: { playerId: "player-1", codeId: "code-1", presentId: "present-1", redeemedAt: new Date("2026-06-07T10:06:00.000Z") } },
    ]);
    await settlements.saveSettlement({
      settlement: {
        sessionId: "session-1",
        subtotal: centsOf(20),
        total: centsOf(20),
        status: "settled",
        settledAt: new Date("2026-06-07T10:30:00.000Z"),
      },
      chargeItems: [
        {
          id: "charge-1",
          source: "time",
          label: "Time",
          amount: moneyFixture(20),
        },
      ],
      adjustments: [],
    });

    await expect(sessions.findActiveByPlayerId("player-1")).resolves.toEqual([
      {
        id: "session-1",
        playerId: "player-1",
        startedAt: new Date("2026-06-07T10:00:00.000Z"),
        status: "active",
      },
    ]);
    await expect(assets.listAssetHoldings("player-1")).resolves.toEqual([
      {
        id: "holding-1",
        assetType: "currency",
        assetCode: "paid",
        quantity: centsOf(100),
      },
    ]);
    // What changed is read off the event that changed it.
    expect(assets.events.map((event) => event.effects)).toEqual([[
      { kind: "asset", assetType: "currency", assetCode: "paid", delta: centsOf(100), reason: "gift.redeem" },
      { kind: "redemption", codeId: "code-1", presentId: "present-1" },
    ]]);
    await expect(redeems.countRedeemCodeUses("code-1")).resolves.toBe(1);
    await expect(redeems.hasPlayerRedeemedPresent("player-1", "present-1")).resolves.toBe(true);
    await expect(settlements.findSettlementBySessionId("session-1")).resolves.toEqual({
      settlement: {
        sessionId: "session-1",
        subtotal: centsOf(20),
        total: centsOf(20),
        status: "settled",
        settledAt: new Date("2026-06-07T10:30:00.000Z"),
      },
      chargeItems: [
        {
          id: "charge-1",
          source: "time",
          label: "Time",
          amount: moneyFixture(20),
        },
      ],
      adjustments: [],
    });
  });
});

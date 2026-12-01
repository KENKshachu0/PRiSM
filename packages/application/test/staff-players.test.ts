import { playerEvents } from "./memory-players";
import { describe, expect, it } from "bun:test";
import {
  AssetDefinitionRepository,
  AssetHolding,
  AssetLedgerEntry,
  AssetRepository,
  Present,
  Player,
  PlayerIdentity,
  PlayerIdentityRepository,
  PlayerRepository,
  PlayerStatus,
  centsOf,
  yuanOf,
} from "@prism/core";
import { createStaffPlayerService } from "../src/index";
import { MemoryAssetRepository } from "./memory-assets";

class MemoryPlayerRepository implements PlayerRepository {
  saved: Player[] = [];
  statuses: Array<{ playerId: string; status: PlayerStatus }> = [];

  constructor(private readonly players: Player[] = []) {}

  async findById(playerId: string): Promise<Player | null> {
    return [...this.players, ...this.saved].find((player) => player.id === playerId) ?? null;
  }

  async listPlayers(): Promise<Player[]> {
    return [...this.players, ...this.saved];
  }

  async save(player: Player): Promise<void> {
    this.saved.push(player);
  }

  async updateStatus(playerId: string, status: PlayerStatus): Promise<void> {
    this.statuses.push({ playerId, status });
  }
}

class MemoryPlayerIdentityRepository implements PlayerIdentityRepository {
  saved: PlayerIdentity[] = [];

  constructor(
    private readonly players: PlayerRepository,
    private readonly identities: PlayerIdentity[] = [],
  ) {}

  async save(identity: PlayerIdentity): Promise<void> {
    this.saved.push(identity);
  }

  async delete(playerId: string, provider: string, subject: string): Promise<void> {
    const remove = (items: PlayerIdentity[]) => {
      const index = items.findIndex(
        (identity) =>
          identity.playerId === playerId &&
          identity.provider === provider &&
          identity.subject === subject,
      );
      if (index >= 0) items.splice(index, 1);
    };
    remove(this.identities);
    remove(this.saved);
  }

  async findPlayerByIdentity(provider: string, subject: string): Promise<Player | null> {
    const identity = [...this.identities, ...this.saved].find(
      (candidate) => candidate.provider === provider && candidate.subject === subject,
    );
    return identity ? this.players.findById(identity.playerId) : null;
  }

  async listByPlayerId(playerId: string): Promise<PlayerIdentity[]> {
    return [...this.identities, ...this.saved].filter((identity) => identity.playerId === playerId);
  }
}

describe("createStaffPlayerService", () => {
  it("creates a player with active status", async () => {
    const players = new MemoryPlayerRepository();
    const service = createStaffPlayerService({
      events: playerEvents(players),
      players,
      id: () => "player-1",
      now: () => new Date("2026-06-07T10:00:00.000Z"),
    });

    const player = await service.createPlayer({
      displayName: "Neri",
    });

    expect(player).toEqual({
      id: "player-1",
      displayName: "Neri",
      status: "active",
      createdAt: new Date("2026-06-07T10:00:00.000Z"),
    });
    expect(players.saved).toEqual([player]);
  });

  it("grants register-time gift assets when staff creates a player", async () => {
    const players = new MemoryPlayerRepository();
    const assets = new MemoryAssetRepository();
    const ids = ["player-1", "holding-1"];
    const service = createStaffPlayerService({
      events: assets.alsoApplying({ player: (player) => players.save(player) }),
      players,
      assets,
      id: () => ids.shift() ?? "extra-id",
      now: () => new Date("2026-06-07T10:00:00.000Z"),
    });

    const player = await service.createPlayer({
      displayName: "Guest",
      initialGrants: [
        {
          assetType: "currency",
          assetCode: "currency.paid",
          amount: 80,
          mergeStrategy: "stack",
          activeAt: null,
          expiresAt: null,
        },
      ],
    });

    expect(player.id).toBe("player-1");
    expect(players.saved).toEqual([player]);
    expect(assets.savedHoldings).toEqual([
      [
        {
          id: "holding-1",
          assetType: "currency",
          assetCode: "currency.paid",
          quantity: centsOf(80),
          activeAt: null,
          expiresAt: null,
        },
      ],
    ]);
    expect(assets.events).toEqual([
      {
        id: "asset-tx:player.register.grant:player-1",
        name: "signup.granted",
        playerId: "player-1",
        occurredAt: new Date("2026-06-07T10:00:00.000Z"),
        payload: { grantCount: 1, source: "player.register.grant" },
      },
    ]);
    expect(assets.ledgerEntries).toEqual([
      {
        assetType: "currency",
        assetCode: "currency.paid",
        delta: centsOf(80),
        reason: "player.register.grant",
        refId: "player-1",
      },
    ]);
  });

  it("grants the configured present when a player is registered", async () => {
    const players = new MemoryPlayerRepository();
    const assets = new MemoryAssetRepository();
    const present = {
      id: "present-welcome",
      name: "新用户欢迎包",
      status: "active",
      oncePerPlayer: false,
      grants: [
        {
          assetType: "currency",
          assetCode: "paid",
          amount: 80,
          mergeStrategy: "stack",
          activeAt: null,
          expiresAt: null,
        },
      ],
    } satisfies Present;
    const assetDefinitions: AssetDefinitionRepository = {
      async save() {},
      async findByCode() {
        return null;
      },
      async listAll() {
        return [
          {
            type: "currency",
            code: "paid",
            name: "余额",
            stackable: true,
            status: "active",
            metadata: null,
          },
        ];
      },
    };
    const ids = ["player-1", "holding-1"];
    const service = createStaffPlayerService({
      events: assets.alsoApplying({ player: (player) => players.save(player) }),
      players,
      assets,
      assetDefinitions,
      redeems: {
        async findPresentById() {
          return present;
        },
      },
      getDefaultRegistrationPresentId: async () => present.id,
      id: () => ids.shift() ?? "extra-id",
      now: () => new Date("2026-06-07T10:00:00.000Z"),
    });

    await service.createPlayer({ displayName: "Guest" });

    expect(assets.savedHoldings[0]).toEqual([
      {
        id: "holding-1",
        assetType: "currency",
        assetCode: "paid",
        quantity: centsOf(80),
        activeAt: null,
        expiresAt: null,
      },
    ]);
    expect(assets.events[0]).toMatchObject({
      name: "signup.granted",
      payload: {
        source: "player.register.present",
        presentId: "present-welcome",
        presentName: "新用户欢迎包",
        grantCount: 1,
      },
    });
    expect(assets.ledgerEntries[0]).toMatchObject({
      assetType: "currency",
      assetCode: "paid",
      delta: centsOf(80),
      reason: "player.register.present",
      refId: "present-welcome",
    });
  });

  it("updates player status for staff management", async () => {
    const players = new MemoryPlayerRepository([
      {
        id: "player-1",
        displayName: "Neri",
        status: "active",
        createdAt: new Date("2026-06-07T10:00:00.000Z"),
      },
    ]);
    const service = createStaffPlayerService({
      events: playerEvents(players),
      players,
      id: () => "unused",
      now: () => new Date("2026-06-07T10:00:00.000Z"),
    });

    await service.updatePlayerStatus({
      playerId: "player-1",
      status: "banned",
    });

    expect(players.statuses).toEqual([
      {
        playerId: "player-1",
        status: "banned",
      },
    ]);
  });

  it("binds and resolves external player identities", async () => {
    const players = new MemoryPlayerRepository([
      {
        id: "player-1",
        displayName: "Neri",
        status: "active",
        createdAt: new Date("2026-06-07T10:00:00.000Z"),
      },
    ]);
    const playerIdentities = new MemoryPlayerIdentityRepository(players);
    const service = createStaffPlayerService({
      events: playerEvents(players, playerIdentities),
      players,
      playerIdentities,
      id: () => "unused",
      now: () => new Date("2026-06-07T10:05:00.000Z"),
    });

    const identity = await service.bindPlayerIdentity({
      playerId: "player-1",
      provider: "qq",
      subject: "10001",
    });

    expect(identity).toEqual({
      playerId: "player-1",
      provider: "qq",
      subject: "10001",
      createdAt: new Date("2026-06-07T10:05:00.000Z"),
    });
    await expect(
      service.resolvePlayerIdentity({
        provider: "qq",
        subject: "10001",
      }),
    ).resolves.toEqual({
      id: "player-1",
      displayName: "Neri",
      status: "active",
      createdAt: new Date("2026-06-07T10:00:00.000Z"),
    });

    await service.deletePlayerIdentity({
      playerId: "player-1",
      provider: "qq",
      subject: "10001",
    });
    await expect(
      service.resolvePlayerIdentity({
        provider: "qq",
        subject: "10001",
      }),
    ).resolves.toBeNull();
  });
});

it("allows cashier external identities without changing payment mode and reserves PRiSM account links", async () => {
  const player: Player = { id: "cashier", displayName: "前台玩家", status: "active", paymentMode: "cashier", createdAt: new Date() };
  const players = new MemoryPlayerRepository([player]);
  const playerIdentities = new MemoryPlayerIdentityRepository(players);
  const service = createStaffPlayerService({ events: playerEvents(players, playerIdentities), players, playerIdentities, id: () => "unused", now: () => new Date() });
  expect(await service.bindPlayerIdentity({ playerId: player.id, provider: " OneBot ", subject: " 114514 " }))
    .toMatchObject({ playerId: player.id, provider: "onebot", subject: "114514" });
  expect(await service.resolvePlayerIdentity({ provider: "onebot", subject: "114514" })).toEqual(player);
  expect(await players.findById(player.id)).toEqual(player);
  await expect(service.bindPlayerIdentity({ playerId: player.id, provider: " WEB-ACCOUNT ", subject: "account-id" }))
    .rejects.toMatchObject({ code: "ACCOUNT_IDENTITY_READ_ONLY" });
  await playerIdentities.save({ playerId: player.id, provider: "web-account", subject: "account-id", createdAt: new Date() });
  await service.deletePlayerIdentity({ playerId: player.id, provider: "web-account", subject: "account-id" });
  expect(await service.resolvePlayerIdentity({ provider: "web-account", subject: "account-id" })).toBeNull();
  expect(playerIdentities.saved).toHaveLength(1);
  await service.deletePlayerIdentity({ playerId: player.id, provider: " ONEBOT ", subject: " 114514 " });
  expect(playerIdentities.saved).toHaveLength(0);
});

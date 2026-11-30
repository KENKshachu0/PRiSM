import type {
  AssetDefinitionRepository,
  AssetGrant,
  AssetMergeStrategy,
  AssetRepository,
  Player,
  PlayerIdentity,
  PlayerIdentityRepository,
  PlayerRepository,
  PlayerStatus,
  RedeemRepository,
  ShopEventStore,
} from "@prism/core";
import { assetEffect, diffAssetHoldings, grantAssets, isActiveInWindow, normalizeExternalIdentity, PrismDomainError } from "@prism/core";
import { assertPresentGrantAssetDefinitionsActive } from "./redeem-service";

export type StaffCreatePlayerInput = {
  staffId?: string;
  displayName: string;
  initialGrants?: Array<{
    assetType: string;
    assetCode: string;
    amount: number;
    mergeStrategy: AssetMergeStrategy;
    activeAt: Date | null;
    expiresAt: Date | null;
    durationMs?: number;
  }>;
};

export type StaffUpdatePlayerStatusInput = {
  staffId?: string;
  playerId: string;
  status: PlayerStatus;
};

export type StaffBindPlayerIdentityInput = {
  staffId?: string;
  playerId: string;
  provider: string;
  subject: string;
};

export type StaffDeletePlayerIdentityInput = {
  staffId?: string;
  exact?: boolean;
  playerId: string;
  provider: string;
  subject: string;
};

export type ResolvePlayerIdentityInput = {
  provider: string;
  subject: string;
};

export type StaffPlayerServiceDependencies = {
  players: PlayerRepository;
  assets?: AssetRepository;
  events?: ShopEventStore;
  assetDefinitions?: AssetDefinitionRepository;
  redeems?: Pick<RedeemRepository, "findPresentById">;
  playerIdentities?: PlayerIdentityRepository;
  getDefaultRegistrationPresentId?: () => Promise<string | null>;
  id: () => string;
  now: () => Date;
};

export type StaffPlayerService = {
  createPlayer(input: StaffCreatePlayerInput): Promise<Player>;
  updatePlayerStatus(input: StaffUpdatePlayerStatusInput): Promise<Player>;
  bindPlayerIdentity(input: StaffBindPlayerIdentityInput): Promise<PlayerIdentity>;
  deletePlayerIdentity(input: StaffDeletePlayerIdentityInput): Promise<void>;
  resolvePlayerIdentity(input: ResolvePlayerIdentityInput): Promise<Player | null>;
};

export function createStaffPlayerService(dependencies: StaffPlayerServiceDependencies): StaffPlayerService {
  return {
    async createPlayer(input) {
      const now = dependencies.now();
      const player: Player = {
        id: dependencies.id(),
        displayName: input.displayName,
        status: "active",
        createdAt: now,
      };
      const grantPlan = input.initialGrants === undefined
        ? await resolveDefaultRegistrationGrants(dependencies, now)
        : {
            grants: input.initialGrants.map((grant) => ({
              ...grant,
              reason: "player.register.grant",
              refId: player.id,
            })),
            transactionKind: "player.register.grant",
            transactionRefId: player.id,
            metadata: { grantCount: input.initialGrants.length },
          };

      if (!grantPlan.grants.length) {
        if (dependencies.events) {
          await dependencies.events.commit({
            id: `player.created:${player.id}`,
            name: "player.changed",
            playerId: player.id,
            staffId: input.staffId ?? null,
            occurredAt: player.createdAt,
            payload: { displayName: player.displayName },
          }, [{ kind: "player", player }]);
        } else {
          await dependencies.players.save(player);
        }
        return player;
      }
      if (!dependencies.assets || !dependencies.events) {
        throw new PrismDomainError("Asset repository is required for register-time grants.", "REGISTER_GRANTS_NOT_CONFIGURED");
      }

      const existingHoldings = await dependencies.assets.listAssetHoldings(player.id);
      const result = grantAssets({
        playerId: player.id,
        existingHoldings,
        grants: grantPlan.grants,
        idFactory: dependencies.id,
        now,
      });

      // The player and what they start with: both or neither.
      await dependencies.events.commit({
        id: `asset-tx:${grantPlan.transactionKind}:${player.id}`,
        name: "signup.granted",
        playerId: player.id,
        ...(input.staffId ? { staffId: input.staffId } : {}),
        occurredAt: player.createdAt,
        payload: { ...grantPlan.metadata, source: grantPlan.transactionKind },
      }, [
        { kind: "player", player },
        assetEffect(diffAssetHoldings(existingHoldings, result.holdings), result.assetLedgerEntries),
      ]);

      return player;
    },

    async updatePlayerStatus(input) {
      const player = await dependencies.players.findById(input.playerId);
      if (!player) {
        throw new PrismDomainError("Player not found.", "PLAYER_NOT_FOUND");
      }

      if (dependencies.events) {
        if (player.status !== input.status) {
          await dependencies.events.commit({
            id: dependencies.id(),
            name: "player.changed",
            playerId: input.playerId,
            staffId: input.staffId ?? null,
            occurredAt: dependencies.now(),
            payload: { status: input.status, previousStatus: player.status },
          }, [{ kind: "player_update", status: input.status }]);
        }
      } else {
        await dependencies.players.updateStatus(input.playerId, input.status);
      }
      return {
        ...player,
        status: input.status,
      };
    },

    async bindPlayerIdentity(input) {
      if (!dependencies.playerIdentities) {
        throw new PrismDomainError("Player identity repository is required.", "PLAYER_IDENTITY_REPOSITORY_NOT_CONFIGURED");
      }

      const player = await dependencies.players.findById(input.playerId);
      if (!player) {
        throw new PrismDomainError("Player not found.", "PLAYER_NOT_FOUND");
      }

      const identity: PlayerIdentity = {
        playerId: input.playerId,
        ...bindableIdentity(input),
        createdAt: dependencies.now(),
      };
      if (dependencies.events) {
        const existingOwner = await dependencies.playerIdentities.findPlayerByIdentity(identity.provider, identity.subject);
        if (existingOwner && existingOwner.id !== input.playerId) {
          throw new PrismDomainError("Identity is already bound to another player.", "IDENTITY_ALREADY_BOUND");
        }
        if (!existingOwner) {
          await dependencies.events.commit({
            id: dependencies.id(),
            name: "player.changed",
            playerId: input.playerId,
            staffId: input.staffId ?? null,
            occurredAt: identity.createdAt,
            payload: { provider: identity.provider, subject: identity.subject },
          }, [{ kind: "player_identity", action: "bind", provider: identity.provider, subject: identity.subject, createdAt: identity.createdAt }]);
        }
      } else {
        await dependencies.playerIdentities.save(identity);
      }
      return identity;
    },

    async deletePlayerIdentity(input) {
      if (!dependencies.playerIdentities) {
        throw new PrismDomainError("Player identity repository is required.", "PLAYER_IDENTITY_REPOSITORY_NOT_CONFIGURED");
      }

      const player = await dependencies.players.findById(input.playerId);
      if (!player) {
        throw new PrismDomainError("Player not found.", "PLAYER_NOT_FOUND");
      }

      const identity = input.exact ? input : normalizeExternalIdentity(input);
      if (dependencies.events) {
        await dependencies.events.commit({
          id: dependencies.id(),
          name: "player.changed",
          playerId: input.playerId,
          staffId: input.staffId ?? null,
          occurredAt: dependencies.now(),
          payload: { provider: identity.provider, subject: identity.subject },
        }, [{ kind: "player_identity", action: "unbind", provider: identity.provider, subject: identity.subject }]);
      } else {
        await dependencies.playerIdentities.delete(input.playerId, identity.provider, identity.subject);
      }
    },

    async resolvePlayerIdentity(input) {
      if (!dependencies.playerIdentities) {
        throw new PrismDomainError("Player identity repository is required.", "PLAYER_IDENTITY_REPOSITORY_NOT_CONFIGURED");
      }

      return dependencies.playerIdentities.findPlayerByIdentity(input.provider, input.subject);
    },
  };
}

async function resolveDefaultRegistrationGrants(
  dependencies: StaffPlayerServiceDependencies,
  now: Date,
): Promise<{
  grants: AssetGrant[];
  transactionKind: string;
  transactionRefId: string;
  metadata: Record<string, unknown>;
}> {
  const presentId = (await dependencies.getDefaultRegistrationPresentId?.())?.trim();
  if (!presentId) {
    return {
      grants: [],
      transactionKind: "player.register.present",
      transactionRefId: "",
      metadata: { grantCount: 0 },
    };
  }
  if (!dependencies.redeems || !dependencies.assetDefinitions) {
    throw new PrismDomainError(
      "Registration present dependencies are not configured.",
      "REGISTER_PRESENTS_NOT_CONFIGURED",
    );
  }

  const present = await dependencies.redeems.findPresentById(presentId);
  if (!present) {
    return {
      grants: [],
      transactionKind: "player.register.present",
      transactionRefId: presentId,
      metadata: { presentId, grantCount: 0 },
    };
  }
  if (present.status === "archived" || !isActiveInWindow(present, now)) {
    return {
      grants: [],
      transactionKind: "player.register.present",
      transactionRefId: present.id,
      metadata: { presentId: present.id, presentName: present.name, grantCount: 0 },
    };
  }

  await assertPresentGrantAssetDefinitionsActive(
    { assetDefinitions: dependencies.assetDefinitions },
    present.grants,
    now,
  );
  const grants = present.grants
    .filter((grant) => isActiveInWindow(grant, now))
    .map((grant) => ({
      ...grant,
      reason: "player.register.present",
      refId: present.id,
    }));
  return {
    grants,
    transactionKind: "player.register.present",
    transactionRefId: present.id,
    metadata: { presentId: present.id, presentName: present.name, grantCount: grants.length },
  };
}

function bindableIdentity(input: { provider: string; subject: string }) {
  const identity = normalizeExternalIdentity(input);
  if (identity.provider === "web-account") {
    throw new PrismDomainError("PRiSM 账号请通过绑定码关联，不能手工修改", "ACCOUNT_IDENTITY_READ_ONLY");
  }
  return identity;
}

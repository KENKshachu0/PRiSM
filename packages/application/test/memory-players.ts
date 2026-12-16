import type { DeviceEvent, EventEffect, Player, PlayerIdentity, PlayerStatus, ShopEvent, ShopEventStore } from "@prism/core";

/** What a test's in-memory players can have done to them: only events do it. */
type Players = {
  findById(id: string): Promise<Player | null>;
  save(player: Player): Promise<void>;
  updateStatus(id: string, status: PlayerStatus): Promise<void>;
  delete?(id: string): Promise<void>;
};
type Identities = {
  save(identity: PlayerIdentity): Promise<void>;
  delete(playerId: string, provider: string, subject: string): Promise<void>;
  deleteByPlayerId?(playerId: string): Promise<void>;
  setName?(provider: string, subject: string, name: string): Promise<void>;
};

export async function applyPlayerEffect(effect: EventEffect, event: ShopEvent, players: Players, identities?: Identities) {
  if (effect.kind === "player") await players.save(effect.player);
  if (effect.kind === "player_update") {
    if (effect.status !== undefined) await players.updateStatus(event.playerId!, effect.status);
  }
  if (effect.kind === "player_delete") {
    await identities?.deleteByPlayerId?.(event.playerId!);
    await players.delete?.(event.playerId!);
  }
  if (effect.kind === "player_identity") {
    if (effect.action === "rename") {
      if (effect.displayName !== undefined) await identities!.setName?.(effect.provider, effect.subject, effect.displayName);
    }
    else if (effect.action === "unbind") await identities!.delete(event.playerId!, effect.provider, effect.subject);
    else await identities!.save({ playerId: event.playerId!, provider: effect.provider, subject: effect.subject, createdAt: effect.createdAt ?? event.occurredAt });
  }
}

export const playerEvents = (players: Players, identities?: Identities): ShopEventStore => ({
  async commit(event, effects) {
    for (const effect of effects) await applyPlayerEffect(effect, event, players, identities);
    return { id: event.id, name: event.name, playerId: event.playerId, payload: event.payload, occurredAt: event.occurredAt } as DeviceEvent;
  },
});

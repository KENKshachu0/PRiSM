/**
 * The games a resource's launcher offers a player. Two questions are answered
 * apart: what the running game takes (anyone using the resource may do that),
 * and which games this player may start (by each game's `access`).
 */
import type { D1DatabaseLike } from "@prism/adapter-d1";
import type { Env } from "../bindings.js";
import { machineRelayNamespace } from "../gateway/machine-relay-gateway.js";
import type { GameControls, LauncherProgram } from "../hardware/node-protocol.js";
import { ACCOUNT_PROFILES_SQL } from "./account-profiles.js";
import type { HostConfig } from "./capabilities/catalog.js";
import { playerIdentityGroupIds, groupIdsInPrograms } from "./identity-groups.js";
import { resolveNodeChannel } from "./nodes.js";
import { hostConfigOf, type Resource } from "./resource.js";

export type Game = { name: string; title: string; controls: GameControls };

export type GameState = {
  /** The launcher can be asked to do things now: connected and not in maintenance. */
  ready: boolean;
  /** What the launcher says is running; null when nothing is or it cannot be asked. */
  program: string | null;
  /** The running program as the shop listed it. */
  running: Game | null;
  /** Whether this player could start the running game themselves. */
  runningStartable: boolean;
  /** The other games this player may start. */
  others: Game[];
};

const gameOf = (program: LauncherProgram): Game => ({
  name: program.name,
  title: program.title || program.name,
  controls: program.controls ?? "cabinet",
});

const mayStart = (program: LauncherProgram, groups: ReadonlySet<string>) => {
  const access = program.access;
  if (access?.mode === "everyone") return true;
  return access?.mode === "groups" && access.groupIds.some((id) => groups.has(id));
};

/**
 * The launcher whose games players see anything of: one with a program that says
 * what it takes or who may start it. Any other launcher leaves the page, and
 * what it costs to read, as they were.
 */
export function playerLauncherOf(device: Resource | null): HostConfig | null {
  const host = device ? hostConfigOf(device) : null;
  return host?.programs.some((program) => program.controls || (program.access && program.access.mode !== "none")) ? host : null;
}

/** The player an account is at this shop, unless the shop disabled them. */
export async function activePlayerId(db: D1DatabaseLike, shopId: string, userId: string): Promise<string | null> {
  const row = await db.prepare(
    `SELECT a.player_id AS playerId FROM ${ACCOUNT_PROFILES_SQL} a
     JOIN players p ON p.shop_id=a.shop_id AND p.id=a.player_id AND p.status='active'
     WHERE a.shop_id=? AND a.user_id=?`,
  ).bind(shopId, userId).first<{ playerId: string }>();
  return row?.playerId ?? null;
}

/**
 * The games as they stand for one player. `playerId` is null for someone who is
 * no player of the shop: they are in no group.
 */
export async function readGames(input: {
  db: D1DatabaseLike; env: Env; shopId: string; device: Resource; host: HostConfig; playerId: string | null;
}): Promise<GameState> {
  const { db, env, shopId, device, host, playerId } = input;
  const target = await resolveNodeChannel(db, shopId, host.nodeId);
  const relay = machineRelayNamespace(env);
  const [live, maintenance, groups] = await Promise.all([
    target?.enabled && relay ? relay.getByName(target.channel).nodeStatus().catch(() => null) : null,
    db.prepare("SELECT value_json FROM device_state WHERE shop_id=? AND device_id=? AND capability='host' AND key='maintenance'")
      .bind(shopId, device.id).first<{ value_json: string }>(),
    playerId && groupIdsInPrograms(host.programs).length ? playerIdentityGroupIds(db, shopId, playerId) : new Set<string>(),
  ]);
  const ready = !!live?.online && maintenance?.value_json !== "true";
  const program = ready ? live?.program ?? null : null;
  const listed = host.programs.find((one) => one.name === program);
  return {
    ready,
    program,
    running: listed ? gameOf(listed) : null,
    runningStartable: !!listed && mayStart(listed, groups),
    others: ready ? host.programs.filter((one) => one.name !== program && mayStart(one, groups)).map(gameOf) : [],
  };
}

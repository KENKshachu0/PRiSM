/**
 * Who is in the shop, and where.
 *
 * Someone is in the shop while they play anywhere or bill anything: every
 * player occupying a resource (a cabinet, a table seat) and every player
 * with an active session. Each of them is listed once, at
 * their most specific place:
 *
 * 1. The resource they occupy, with its head count and capacity. Someone seen
 *    on two resources (they moved before the first timed out) is listed at the
 *    one they were seen on last.
 * 2. Otherwise their most specific plan: among the plans they bill, one that
 *    none of the others requires (an add-on rather than the base it needs);
 *    the latest started when several qualify, then by name.
 *
 * Asking for one resource or one plan by name lists everyone on that resource,
 * or everyone billing that plan, wherever they are listed otherwise.
 */
import type { D1DatabaseLike } from "@prism/adapter-d1";
import type { StaffActiveSessionListItem } from "@prism/application";
import {
  ANONYMOUS_PLAYER_LABEL,
  botMessage,
  buildPricingRelationGraph,
  isStartablePricingKind,
  parseIdentityNames,
  resolveIdentityName,
  type BotMessage,
  type BotMessagePlayer,
  type IdentityNames,
  type PricingConfig,
  type PricingRelationGraph,
} from "@prism/core";
import type { OccupancyService, ResourceOccupancy } from "./occupancy/service.js";

export type RosterMember = {
  playerId: string;
  displayName: string | null;
  identities: Array<{ provider: string; subject: string; name?: string; names?: IdentityNames }>;
  since: Date;
  privacyMode?: boolean;
};

export type RosterGroup =
  | { kind: "resource"; id: string; name: string; capacity: number; members: RosterMember[] }
  /** `id` is null for the unpriced placeholder session of a shop without time plans. */
  | { kind: "plan"; id: string | null; name: string; members: RosterMember[] };

export type Roster = { total: number; groups: RosterGroup[] };

/** What the unpriced placeholder session is called. */
const PLACEHOLDER_PLAN_NAME = "计费";

type InShop = {
  playerId: string;
  displayName: string;
  identities: Array<{ provider: string; subject: string; name?: string }>;
  sessions: StaffActiveSessionListItem[];
};

function relationGraph(plans: readonly PricingConfig[]): PricingRelationGraph | null {
  try {
    return buildPricingRelationGraph(plans.filter((plan) => isStartablePricingKind(plan.kind)));
  } catch {
    return null;
  }
}

/** Every plan `planId` needs, directly or through another. */
function requiredBy(graph: PricingRelationGraph | null, planId: string): Set<string> {
  const found = new Set<string>();
  const visit = (id: string) => {
    for (const dependency of graph?.requiresOf(id) ?? []) {
      if (found.has(dependency)) continue;
      found.add(dependency);
      visit(dependency);
    }
  };
  visit(planId);
  return found;
}

/** The session that places a player when they occupy nothing. */
export function mostSpecificSession<S extends { pricingConfigId?: string | null; startedAt: Date }>(
  sessions: readonly S[],
  graph: PricingRelationGraph | null,
  nameOf: (planId: string) => string,
): S | undefined {
  const needed = new Set(sessions.flatMap((session) => session.pricingConfigId ? [...requiredBy(graph, session.pricingConfigId)] : []));
  const candidates = sessions.filter((session) => !session.pricingConfigId || !needed.has(session.pricingConfigId));
  return [...(candidates.length ? candidates : sessions)].sort((a, b) =>
    b.startedAt.getTime() - a.startedAt.getTime()
    || (a.pricingConfigId ? nameOf(a.pricingConfigId) : "").localeCompare(b.pricingConfigId ? nameOf(b.pricingConfigId) : ""))[0];
}

export function createRoster(dependencies: {
  db: D1DatabaseLike;
  shopId: string;
  /** Every active session in the shop with its player's identities. */
  listActiveSessions(): Promise<StaffActiveSessionListItem[]>;
  /** The shop's plans, archived ones included, for names and relations. */
  listPlans(): Promise<readonly PricingConfig[]>;
  occupancy: OccupancyService;
}) {
  const { db, shopId } = dependencies;

  async function read() {
    const [sessions, plans, resources] = await Promise.all([
      dependencies.listActiveSessions(),
      dependencies.listPlans(),
      dependencies.occupancy.current(),
    ]);
    const players = new Map<string, InShop>();
    for (const session of sessions) {
      const player: InShop = players.get(session.playerId) ?? {
        playerId: session.playerId,
        displayName: session.playerDisplayName,
        identities: session.identities ?? [],
        sessions: [],
      };
      player.sessions.push(session);
      players.set(session.playerId, player);
    }
    // Occupants who bill nothing are still in the shop; their identities let a bot name them.
    const strangers = [...new Set(resources.flatMap((resource) => resource.occupants)
      .flatMap((occupant) => players.has(occupant.playerId) ? [] : [occupant.playerId]))];
    // Everyone's identities, each with what its platform calls them, for a bot there to say.
    const everyone = [...players.keys(), ...strangers];
    const identities = new Map<string, Array<{ provider: string; subject: string; name?: string; names?: IdentityNames }>>();
    const privacyById = new Map<string, boolean>();
    if (everyone.length) {
      const [rows, privacyRows] = await Promise.all([
        db.prepare(
          `SELECT player_id, provider, subject, names_json FROM player_identities
           WHERE shop_id = ? AND player_id IN (SELECT value FROM json_each(?)) ORDER BY created_at, provider, subject`,
        ).bind(shopId, JSON.stringify(everyone)).all<{ player_id: string; provider: string; subject: string; names_json: string | null }>(),
        db.prepare(
          `SELECT id, privacy_mode FROM players
           WHERE shop_id = ? AND id IN (SELECT value FROM json_each(?))`,
        ).bind(shopId, JSON.stringify(everyone)).all<{ id: string; privacy_mode: number }>(),
      ]);
      for (const row of privacyRows.results) {
        privacyById.set(row.id, Boolean(row.privacy_mode));
      }
      for (const row of rows.results) {
        const names = parseIdentityNames(row.names_json);
        const defaultName = resolveIdentityName(names, { preferScope: false });
        identities.set(row.player_id, [...(identities.get(row.player_id) ?? []),
          {
            provider: row.provider,
            subject: row.subject,
            ...(defaultName ? { name: defaultName } : {}),
            ...(Object.keys(names).length ? { names } : {}),
          }]);
      }
      // A player billing here is listed with their identities as the sessions read them, now with names.
      for (const player of players.values()) {
        const named = identities.get(player.playerId);
        if (named) player.identities = player.identities.map((one) =>
          named.find((other) => other.provider === one.provider && other.subject === one.subject) ?? one);
      }
    }
    const names = new Map(plans.map((plan) => [plan.id, plan.name]));
    return { players, resources, identities, privacyById, graph: relationGraph(plans), nameOf: (id: string) => names.get(id) ?? id, plans };
  }

  type Read = Awaited<ReturnType<typeof read>>;

  function member(state: Read, occupant: ResourceOccupancy["occupants"][number]): RosterMember {
    const player = state.players.get(occupant.playerId);
    return {
      playerId: occupant.playerId,
      displayName: occupant.displayName ?? player?.displayName ?? null,
      identities: player?.identities ?? state.identities.get(occupant.playerId) ?? [],
      since: occupant.since,
      privacyMode: state.privacyById.get(occupant.playerId) ?? false,
    };
  }

  const inShopMember = (state: Read, player: InShop, since: Date): RosterMember => ({
    playerId: player.playerId,
    displayName: player.displayName,
    identities: player.identities,
    since,
    privacyMode: state.privacyById.get(player.playerId) ?? false,
  });

  const total = (groups: RosterGroup[]) => groups.reduce((sum, group) => sum + group.members.length, 0);

  return {
    async list(): Promise<Roster> {
      const state = await read();
      // Where each known occupant is listed: the resource they were seen on last.
      const placeOf = new Map<string, { resourceId: string; seen: number }>();
      for (const resource of state.resources) {
        for (const occupant of resource.occupants) {
          const seen = occupant.lastSeenAt.getTime();
          const current = placeOf.get(occupant.playerId);
          if (!current || seen > current.seen) placeOf.set(occupant.playerId, { resourceId: resource.resourceId, seen });
        }
      }
      const planGroups = new Map<string, RosterGroup & { kind: "plan" }>();
      for (const player of state.players.values()) {
        if (placeOf.has(player.playerId)) continue;
        const session = mostSpecificSession(player.sessions, state.graph, state.nameOf)!;
        const id = session.pricingConfigId ?? null;
        const key = id ?? "";
        const group = planGroups.get(key) ?? { kind: "plan" as const, id, name: id ? state.nameOf(id) : PLACEHOLDER_PLAN_NAME, members: [] };
        group.members.push(inShopMember(state, player, session.startedAt));
        planGroups.set(key, group);
      }
      const resourceGroups: RosterGroup[] = state.resources.flatMap((resource) => {
        const members = resource.occupants
          .filter((occupant) => placeOf.get(occupant.playerId)?.resourceId === resource.resourceId)
          .map((occupant) => member(state, occupant));
        return members.length
          ? [{ kind: "resource" as const, id: resource.resourceId, name: resource.name, capacity: resource.capacity, members }]
          : [];
      });
      const groups = [...planGroups.values(), ...resourceGroups];
      return { total: total(groups), groups };
    },

    /** One resource (by name or alias) or one plan (by name), or null when nothing is called that. */
    async only(name: string): Promise<Roster | null> {
      const wanted = name.trim().toLowerCase();
      if (!wanted) return null;
      const state = await read();
      const aliases = await db.prepare("SELECT id, aliases_json FROM machines WHERE shop_id = ?")
        .bind(shopId).all<{ id: string; aliases_json: string | null }>();
      const aliasOf = new Map(aliases.results.map((row) => {
        try {
          const parsed: unknown = JSON.parse(row.aliases_json ?? "[]");
          return [row.id, Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : []];
        } catch {
          return [row.id, []];
        }
      }));
      const resource = state.resources.find((candidate) =>
        candidate.name.trim().toLowerCase() === wanted
        || (aliasOf.get(candidate.resourceId) ?? []).some((alias) => alias.trim().toLowerCase() === wanted));
      if (resource) {
        const group: RosterGroup = {
          kind: "resource", id: resource.resourceId, name: resource.name, capacity: resource.capacity,
          members: resource.occupants.map((occupant) => member(state, occupant)),
        };
        return { total: group.members.length, groups: [group] };
      }
      const plan = state.plans.find((candidate) => candidate.name.trim().toLowerCase() === wanted);
      if (!plan) return null;
      const members = [...state.players.values()].flatMap((player) => {
        const session = player.sessions.find((candidate) => candidate.pricingConfigId === plan.id);
        return session ? [inShopMember(state, player, session.startedAt)] : [];
      });
      return { total: members.length, groups: [{ kind: "plan", id: plan.id, name: plan.name, members }] };
    },

    /** Whether one player is in the shop: the plans they bill and the resources they occupy. */
    async ofPlayer(playerId: string) {
      const state = await read();
      const player = state.players.get(playerId);
      const occupying = state.resources.filter((resource) => resource.occupants.some((occupant) => occupant.playerId === playerId));
      return {
        inShop: !!player || occupying.length > 0,
        plans: (player?.sessions ?? []).map((session) => ({
          pricingConfigId: session.pricingConfigId ?? null,
          planName: session.pricingConfigId ? state.nameOf(session.pricingConfigId) : PLACEHOLDER_PLAN_NAME,
          startedAt: session.startedAt,
        })),
        occupying: occupying.map((resource) => ({ resourceId: resource.resourceId, name: resource.name })),
      };
    },
  };
}

export type RosterService = ReturnType<typeof createRoster>;

/** Where the whole-shop roster puts everyone who occupies no resource. */
const OTHER_PLAYERS_LABEL = "其他";

/**
 * What a bot says for a roster. The whole shop lists players at the resource
 * they occupy and everyone else together under 「其他」, whatever plan they
 * bill; one resource or plan asked for by name (`named`) is listed as it is.
 */
export function rosterMessage(roster: Roster, named = false, options: { hidePrivate?: boolean } = {}): BotMessage {
  const groups: Array<{ heading: (count: number) => string; members: RosterMember[] }> = [];
  const heading = (group: RosterGroup) => (count: number) =>
    group.kind === "resource" ? `${group.name} ( ${count}/${group.capacity} )` : `${group.name} ( ${count}人 )`;
  if (named) {
    const [only] = roster.groups;
    if (only && !only.members.length && roster.groups.length === 1) return botMessage(heading(only)(0));
    for (const group of roster.groups) groups.push({ heading: heading(group), members: group.members });
  } else {
    for (const group of roster.groups) if (group.kind === "resource") groups.push({ heading: heading(group), members: group.members });
    const others = roster.groups.flatMap((group) => (group.kind === "plan" ? group.members : []));
    if (others.length) groups.push({ heading: (count) => `${OTHER_PLAYERS_LABEL} ( ${count}人 )`, members: others });
  }
  const shown = groups.filter((group) => group.members.length);
  const total = shown.reduce((sum, group) => sum + group.members.length, 0);
  if (!total) return botMessage("🫥 窝里目前没有玩家呢");
  const parts: Array<string | BotMessagePlayer> = [`[总计 ${total} 人]`];
  for (const group of shown) {
    parts.push(`\n\n${group.heading(group.members.length)}：\n`);
    group.members.forEach(({ playerId, displayName, identities, privacyMode }, index) =>
      parts.push(
        index ? ", - " : "- ",
        options.hidePrivate && privacyMode ? ANONYMOUS_PLAYER_LABEL : { playerId, displayName, identities },
      ));
  }
  return botMessage(...parts);
}

/** Rich Markdown version of `rosterMessage` with grouped sections, capacity badges, and durations. */
export function rosterMarkdown(
  roster: Roster,
  named = false,
  options: { shopName: string; hidePrivate?: boolean; nowMs?: number },
): BotMessage {
  const groups: Array<{ icon: string; heading: string; members: RosterMember[] }> = [];
  const nowMs = options.nowMs ?? Date.now();
  const fmtDur = (since: Date) => {
    const mins = Math.max(0, Math.floor((nowMs - since.getTime()) / 60_000));
    return mins >= 60 ? `${Math.floor(mins / 60)}h${mins % 60}m` : `${mins}m`;
  };
  if (named) {
    const [only] = roster.groups;
    if (only && !only.members.length && roster.groups.length === 1) {
      const badge = only.kind === "resource" ? `\`0/${only.capacity}\`` : "`0 人`";
      return botMessage(`### 👥 ${only.name} · ${options.shopName}\n> 当前暂无玩家（${badge}）`);
    }
    for (const group of roster.groups) {
      const count = group.members.length;
      groups.push({
        icon: group.kind === "resource" ? "🕹️" : "📍",
        heading: group.kind === "resource" ? `${group.name}（\`${count}/${group.capacity}\`）` : `${group.name}（\`${count} 人\`）`,
        members: group.members,
      });
    }
  } else {
    for (const group of roster.groups) {
      if (group.kind !== "resource") continue;
      groups.push({
        icon: "🕹️",
        heading: `${group.name}（\`${group.members.length}/${group.capacity}\`）`,
        members: group.members,
      });
    }
    const others = roster.groups.flatMap((group) => (group.kind === "plan" ? group.members : []));
    if (others.length) {
      groups.push({
        icon: "📍",
        heading: `${OTHER_PLAYERS_LABEL}（\`${others.length} 人\`）`,
        members: others,
      });
    }
  }

  const shown = groups.filter((group) => group.members.length);
  const total = shown.reduce((sum, group) => sum + group.members.length, 0);
  if (!total) {
    return botMessage(`### 👥 在店玩家 · ${options.shopName}\n> 🫥 窝里目前没有玩家呢`);
  }

  const parts: Array<string | BotMessagePlayer> = [
    `### 👥 在店玩家 · ${options.shopName}\n> 当前共 **${total}** 人在店\n\n***`,
  ];
  for (const group of shown) {
    parts.push(`\n**${group.icon} ${group.heading}**`);
    for (const member of group.members) {
      const hidden = options.hidePrivate && member.privacyMode;
      parts.push(
        "\n- ",
        hidden ? ANONYMOUS_PLAYER_LABEL : { playerId: member.playerId, displayName: member.displayName, identities: member.identities },
        ` · \`${fmtDur(member.since)}\``,
      );
    }
    parts.push("\n");
  }
  return botMessage(...parts);
}

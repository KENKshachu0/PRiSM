/**
 * Flat scoped display names for a player identity, stored in `player_identities.names_json`
 * as a canonical JSON object keyed by scope, e.g.:
 *   `{"default":"全局昵称","group:<groupOpenId>":"群名片","guild:<guildId>":"服务器昵称"}`
 *
 * Every scope lives at the same flat level rather than hardcoding "group" or splitting
 * default and scoped names into separate columns.
 */

export const DEFAULT_IDENTITY_NAME_SCOPE = "default";

/** Special identity provider bound automatically when a front-desk cashier card profile is registered. */
export const CASHIER_IDENTITY_PROVIDER = "cashier";

export type IdentityNames = Record<string, string>;

/** Convenience helper to build the scope key for a chat group's member card. */
export function groupIdentityNameScope(groupId: string): string {
  return `group:${groupId.trim()}`;
}

function cleanEntry(scope: unknown, value: unknown): [string, string] | null {
  if (typeof scope !== "string" || typeof value !== "string") return null;
  const k = scope.trim().slice(0, 160);
  const v = value.trim().slice(0, 100);
  if (!k || !v) return null;
  return [k, v];
}

function canonicalRecord(byScope: ReadonlyMap<string, string>): IdentityNames {
  const out: IdentityNames = {};
  const keys = [...byScope.keys()].sort((a, b) => {
    if (a === DEFAULT_IDENTITY_NAME_SCOPE) return -1;
    if (b === DEFAULT_IDENTITY_NAME_SCOPE) return 1;
    return a.localeCompare(b);
  });
  for (const key of keys) {
    out[key] = byScope.get(key)!;
  }
  return out;
}

/**
 * Parse `player_identities.names_json` into a normalized `{ [scope]: name }` record.
 * Also tolerates a legacy plain-text string by mapping it to `{ default: value }`.
 */
export function parseIdentityNames(raw: string | null | undefined): IdentityNames {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return {};
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const byScope = new Map<string, string>();
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          const cleaned = cleanEntry(k, v);
          if (cleaned) byScope.set(cleaned[0], cleaned[1]);
        }
        return canonicalRecord(byScope);
      }
      return {};
    } catch {
      return {};
    }
  }
  const legacy = cleanEntry(DEFAULT_IDENTITY_NAME_SCOPE, trimmed);
  return legacy ? { [legacy[0]]: legacy[1] } : {};
}

/** Serialize normalized flat scoped names to canonical JSON (or `null` when empty). */
export function serializeIdentityNames(names: Readonly<Record<string, string>> | null | undefined): string | null {
  if (!names) return null;
  const byScope = new Map<string, string>();
  for (const [k, v] of Object.entries(names)) {
    const cleaned = cleanEntry(k, v);
    if (cleaned) byScope.set(cleaned[0], cleaned[1]);
  }
  return byScope.size ? JSON.stringify(canonicalRecord(byScope)) : null;
}

/** Merge partial `{ [scope]: name }` updates into an existing `names_json` column value. */
export function mergeIdentityNames(
  existing: string | null | undefined,
  updates: Readonly<Record<string, string>>,
): string | null {
  const byScope = new Map<string, string>(Object.entries(parseIdentityNames(existing)));
  for (const [k, v] of Object.entries(updates)) {
    const cleaned = cleanEntry(k, v);
    if (cleaned) byScope.set(cleaned[0], cleaned[1]);
  }
  return byScope.size ? JSON.stringify(canonicalRecord(byScope)) : null;
}

/**
 * Resolve the best display name from a flat scoped-names map:
 * - `preferScope = true` (default): `names[scope]` -> `names.default` -> first non-empty value
 * - `preferScope = false`: `names.default` -> `names[scope]` -> first non-empty value
 */
export function resolveIdentityName(
  names: Readonly<Record<string, string>> | null | undefined,
  options: { scope?: string; preferScope?: boolean } = {},
): string | undefined {
  if (!names) return undefined;
  const defaultName = names[DEFAULT_IDENTITY_NAME_SCOPE]?.trim() || undefined;
  const scope = options.scope?.trim() || undefined;
  const scopeHit = scope ? names[scope]?.trim() || undefined : undefined;
  const firstAny = Object.values(names).find((v) => v.trim().length > 0)?.trim();
  if (options.preferScope === false) {
    return defaultName ?? scopeHit ?? firstAny;
  }
  return scopeHit ?? defaultName ?? firstAny;
}

/** Collect an identity's default name and deduplicated additional scoped names for UI display. */
export function collectIdentityNames(
  names: Readonly<Record<string, string>> | null | undefined,
): { defaultName?: string; extraNames: string[] } {
  if (!names) return { extraNames: [] };
  const defaultName = names[DEFAULT_IDENTITY_NAME_SCOPE]?.trim() || undefined;
  const seen = new Set<string>(defaultName ? [defaultName] : []);
  const extraNames: string[] = [];
  for (const [scope, raw] of Object.entries(names)) {
    if (scope === DEFAULT_IDENTITY_NAME_SCOPE) continue;
    const cleaned = raw.trim();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    extraNames.push(cleaned);
  }
  return { ...(defaultName ? { defaultName } : {}), extraNames };
}

/* --------------------- Shop-level dynamic defaultName rule --------------------- */

export const PLAYER_DISPLAY_NAME_RULE_KEY = "player.display_name_rule";

export type PlayerDisplayNameSource = {
  /** Platform identity provider (e.g. `qqbot`, `onebot`, `discord`, or `*` for any platform identity). */
  provider: string;
  /** Scope key inside `identity.names` (e.g. `group:<id>`, `guild:<id>`, `default`, or `*` for any scope). */
  scope: string;
};

/**
 * Shop-level dynamic `defaultName` reference rule (`app_settings` key `player.display_name_rule`).
 * Stores NO copied name string — resolves a player's display name live by walking
 * `sources` in priority order and falling back to the canonical PRiSM ID when none match.
 */
export type PlayerDisplayNameRule = {
  sources: PlayerDisplayNameSource[];
};

export const DEFAULT_PLAYER_DISPLAY_NAME_RULE: PlayerDisplayNameRule = {
  sources: [
    { provider: "*", scope: DEFAULT_IDENTITY_NAME_SCOPE },
    { provider: "*", scope: "*" },
  ],
};

const MAX_DISPLAY_NAME_SOURCES = 20;
const PROVIDER_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;

export function normalizePlayerDisplayNameRule(value: unknown): PlayerDisplayNameRule {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { sources: DEFAULT_PLAYER_DISPLAY_NAME_RULE.sources.map((s) => ({ ...s })) };
  }
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.sources)) {
    return { sources: DEFAULT_PLAYER_DISPLAY_NAME_RULE.sources.map((s) => ({ ...s })) };
  }
  const seen = new Set<string>();
  const sources: PlayerDisplayNameSource[] = [];
  for (const item of record.sources) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    const provider = typeof entry.provider === "string" ? entry.provider.trim().toLowerCase() : "";
    const scope = typeof entry.scope === "string" ? entry.scope.trim().slice(0, 160) : "";
    if (!provider || !scope) continue;
    if (provider !== "*" && !PROVIDER_PATTERN.test(provider)) continue;
    if (provider === "web-account" || provider === "aime") continue;
    const dedupKey = `${provider}\u0000${scope}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    sources.push({ provider, scope });
    if (sources.length >= MAX_DISPLAY_NAME_SOURCES) break;
  }
  return { sources };
}

export type PlayerNameResolutionInput = {
  playerId: string;
  identities?: ReadonlyArray<{
    provider: string;
    subject?: string;
    name?: string | null;
    displayName?: string | null;
    names?: Readonly<Record<string, string>> | null;
  }>;
};

export type PlayerDefaultNameMatch = {
  name: string;
  via:
    | { kind: "rule"; provider: string; scope: string }
    | { kind: "prism_id" };
};

function identityFlatNames(
  identity: NonNullable<PlayerNameResolutionInput["identities"]>[number],
): IdentityNames {
  if (identity.names && Object.keys(identity.names).length) {
    const out: IdentityNames = {};
    for (const [k, v] of Object.entries(identity.names)) {
      const cleaned = cleanEntry(k, v);
      if (cleaned) out[cleaned[0]] = cleaned[1];
    }
    if (Object.keys(out).length) return out;
  }
  const fallback = (identity.name ?? identity.displayName ?? "").trim();
  return fallback ? { [DEFAULT_IDENTITY_NAME_SCOPE]: fallback } : {};
}

function isPlatformIdentity(provider: string): boolean {
  return provider !== "web-account" && provider !== "aime";
}

/**
 * Resolve a player's display name dynamically by reference (no copied strings, no placeholder heuristics):
 * 1. Walk `rule.sources` in priority order (`{ provider, scope }`, supporting `*` wildcards).
 * 2. Final fallback: canonical PRiSM ID (`playerId`).
 */
export function resolvePlayerDefaultNameMatch(
  player: PlayerNameResolutionInput,
  rule?: PlayerDisplayNameRule | null,
): PlayerDefaultNameMatch {
  const effective = rule ?? DEFAULT_PLAYER_DISPLAY_NAME_RULE;
  const platformIds = (player.identities ?? [])
    .filter((id) => isPlatformIdentity(id.provider))
    .map((id) => ({ provider: id.provider, names: identityFlatNames(id) }));

  for (const source of effective.sources) {
    for (const id of platformIds) {
      if (source.provider !== "*" && id.provider !== source.provider) continue;
      if (source.scope === "*") {
        const defaultHit = id.names[DEFAULT_IDENTITY_NAME_SCOPE];
        if (defaultHit) return { name: defaultHit, via: { kind: "rule", provider: id.provider, scope: DEFAULT_IDENTITY_NAME_SCOPE } };
        const firstEntry = Object.entries(id.names)[0];
        if (firstEntry) return { name: firstEntry[1], via: { kind: "rule", provider: id.provider, scope: firstEntry[0] } };
      } else {
        const hit = id.names[source.scope];
        if (hit) return { name: hit, via: { kind: "rule", provider: id.provider, scope: source.scope } };
      }
    }
  }

  return { name: player.playerId, via: { kind: "prism_id" } };
}

/** Dynamic `defaultName` helper: resolves a player's display name by reference without storing strings. */
export function resolvePlayerDefaultName(
  player: PlayerNameResolutionInput,
  rule?: PlayerDisplayNameRule | null,
): string {
  return resolvePlayerDefaultNameMatch(player, rule).name;
}

/** Alias matching the domain concept `defaultName(player, rule)`. */
export const defaultName = resolvePlayerDefaultName;

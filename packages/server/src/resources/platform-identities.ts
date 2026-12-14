/**
 * Platform identities: the chat accounts (QQ, OneBot, …) on a shop player's
 * profile, kept in `player_identities` like every other identity. A PRiSM web
 * account owns a profile through its own `web-account` identity there (see
 * `account-profiles.ts`); the platform identities on that profile are the
 * account's. Nothing else records the pair: the binding code only proves an
 * account controls a chat account so it may claim the profile that identity
 * belongs to.
 *
 * Neither the PRiSM account itself (`web-account`), a physical card (`aime`),
 * nor a front-desk cashier registration (`cashier`) is a platform identity.
 */
import type { D1DatabaseLike } from "@prism/adapter-d1";
import {
  DEFAULT_PLATFORM_BINDING_POLICY,
  NON_PLATFORM_IDENTITY_PROVIDERS,
  evaluatePlatformBinding,
  isValidPlatformBindingProvider,
  listBotV2ReferencedChannels,
  parseBotChatChannel,
  parseBotConfigV2,
  parseIdentityNames,
  parsePlatformBindingPolicyJson,
  resolveIdentityName,
  type IdentityNames,
  type PlatformBindingEvaluation,
  type PlatformBindingPolicy,
} from "@prism/core";
import { ACCOUNT_PROFILES_SQL } from "./account-profiles.js";

export const NON_PLATFORM_PROVIDERS = NON_PLATFORM_IDENTITY_PROVIDERS;

/** SQL predicate on an aliased `player_identities` row: it is a platform identity. */
export function platformIdentitySql(alias: string): string {
  return `${alias}.provider NOT IN (${NON_PLATFORM_PROVIDERS.map((p) => `'${p}'`).join(",")})`;
}

/**
 * SQL `EXISTS(...)` that is true when the web account owns a profile with any
 * platform identity in the shop. Binds `shopId, userId` in that order.
 */
export const ACCOUNT_HAS_PLATFORM_IDENTITY_SQL = `EXISTS(
  SELECT 1 FROM ${ACCOUNT_PROFILES_SQL} pa
  JOIN player_identities pi ON pi.shop_id = pa.shop_id AND pi.player_id = pa.player_id
  WHERE pa.shop_id = ? AND pa.user_id = ? AND ${platformIdentitySql("pi")})`;

export function shopBindingPolicy(shop: { binding_policy_json?: string | null }): PlatformBindingPolicy {
  return parsePlatformBindingPolicyJson(shop.binding_policy_json);
}

/**
 * SQL boolean expression evaluating whether a web account satisfies `policy`
 * inside a shop, with matching bind parameter list for `(shopId, userId)`.
 */
export function accountBindingSql(policy: PlatformBindingPolicy): {
  sql: string;
  binds: (shopId: string, userId: string) => Array<string | number>;
} {
  if (policy.providers.length === 0) {
    return {
      sql: ACCOUNT_HAS_PLATFORM_IDENTITY_SQL,
      binds: (shopId, userId) => [shopId, userId],
    };
  }
  const providersJson = JSON.stringify(policy.providers);
  if (policy.mode === "all") {
    return {
      sql: `(
  SELECT COUNT(DISTINCT pi.provider) FROM ${ACCOUNT_PROFILES_SQL} pa
  JOIN player_identities pi ON pi.shop_id = pa.shop_id AND pi.player_id = pa.player_id
  WHERE pa.shop_id = ? AND pa.user_id = ? AND ${platformIdentitySql("pi")}
    AND pi.provider IN (SELECT value FROM json_each(?))) >= ?`,
      binds: (shopId, userId) => [shopId, userId, providersJson, policy.providers.length],
    };
  }
  return {
    sql: `EXISTS(
  SELECT 1 FROM ${ACCOUNT_PROFILES_SQL} pa
  JOIN player_identities pi ON pi.shop_id = pa.shop_id AND pi.player_id = pa.player_id
  WHERE pa.shop_id = ? AND pa.user_id = ? AND ${platformIdentitySql("pi")}
    AND pi.provider IN (SELECT value FROM json_each(?)))`,
    binds: (shopId, userId) => [shopId, userId, providersJson],
  };
}

export async function accountHasPlatformIdentity(
  db: D1DatabaseLike,
  shopId: string,
  userId: string,
  policy: PlatformBindingPolicy = DEFAULT_PLATFORM_BINDING_POLICY,
): Promise<boolean> {
  const query = accountBindingSql(policy);
  const row = await db
    .prepare(`SELECT ${query.sql} AS bound`)
    .bind(...query.binds(shopId, userId))
    .first<{ bound: number }>();
  return !!row?.bound;
}

export type AccountPlatformIdentity = {
  playerId: string;
  provider: string;
  subject: string;
  displayName?: string;
  names?: IdentityNames;
  verifiedAt: string;
};

/** The platform identities on the profile a web account owns in a shop. */
export async function listAccountPlatformIdentities(
  db: D1DatabaseLike,
  shopId: string,
  userId: string,
): Promise<AccountPlatformIdentity[]> {
  const rows = await db
    .prepare(
      `SELECT pa.player_id AS playerId, pi.provider, pi.subject, pi.names_json AS namesJson, pi.created_at AS verifiedAt
       FROM ${ACCOUNT_PROFILES_SQL} pa
       JOIN player_identities pi ON pi.shop_id = pa.shop_id AND pi.player_id = pa.player_id
       WHERE pa.shop_id = ? AND pa.user_id = ? AND ${platformIdentitySql("pi")}
       ORDER BY pi.provider, pi.subject`,
    )
    .bind(shopId, userId)
    .all<{
      playerId: string;
      provider: string;
      subject: string;
      namesJson: string | null;
      verifiedAt: string;
    }>();
  return rows.results.map(({ namesJson, ...row }) => {
    const names = parseIdentityNames(namesJson);
    const resolved = resolveIdentityName(names, { preferScope: false });
    return {
      ...row,
      ...(resolved ? { displayName: resolved } : {}),
      ...(Object.keys(names).length ? { names } : {}),
    };
  });
}

export async function accountBindingProgress(
  db: D1DatabaseLike,
  shopId: string,
  userId: string,
  policy: PlatformBindingPolicy,
): Promise<{ identities: AccountPlatformIdentity[] } & PlatformBindingEvaluation> {
  const identities = await listAccountPlatformIdentities(db, shopId, userId);
  return {
    identities,
    ...evaluatePlatformBinding(
      identities.map((item) => item.provider),
      policy,
    ),
  };
}

function addDestinationProvider(target: unknown, add: (provider: string) => void): void {
  if (typeof target !== "string") return;
  const trimmed = target.trim();
  const sep = trimmed.indexOf(":");
  if (sep <= 0) return;
  const prefix = trimmed.slice(0, sep).trim().toLowerCase();
  if (prefix === "private") return;
  add(prefix);
}

function collectDestinationProviders(groups: unknown, add: (provider: string) => void): void {
  if (!Array.isArray(groups)) return;
  for (const group of groups) {
    if (!group || typeof group !== "object" || Array.isArray(group)) continue;
    const to = (group as { to?: unknown }).to;
    if (!Array.isArray(to)) continue;
    for (const target of to) {
      addDestinationProvider(target, add);
    }
  }
}

function collectChatRuleProviders(rules: unknown, add: (provider: string) => void): void {
  if (!Array.isArray(rules)) return;
  for (const rule of rules) {
    if (!rule || typeof rule !== "object" || Array.isArray(rule)) continue;
    addDestinationProvider((rule as { channel?: unknown }).channel, add);
  }
}

const PREFERRED_PROVIDER_ORDER = new Map<string, number>([
  ["qqbot", 0],
  ["onebot", 1],
]);

/**
 * Auto-discover non-system platform identity providers relevant to a shop
 * from configured Bot capabilities and existing `player_identities`.
 */
export async function listShopBindingProviderOptions(
  db: D1DatabaseLike,
  shopId: string,
): Promise<string[]> {
  const providers = new Set<string>();
  const add = (provider: string) => {
    const clean = provider.trim().toLowerCase();
    if (isValidPlatformBindingProvider(clean)) {
      providers.add(clean);
    }
  };

  const [botRows, identityRows] = await Promise.all([
    db
      .prepare("SELECT adapter, config_json FROM shop_bots WHERE shop_id = ?")
      .bind(shopId)
      .all<{ adapter: string; config_json: string | null }>(),
    db
      .prepare(
        `SELECT DISTINCT provider FROM player_identities
         WHERE shop_id = ? AND ${platformIdentitySql("player_identities")}`,
      )
      .bind(shopId)
      .all<{ provider: string }>(),
  ]);

  for (const row of botRows.results) {
    if (row.adapter === "qq_official") {
      add("qqbot");
    }
    try {
      const cfg = parseBotConfigV2(JSON.parse(row.config_json || "{}"));
      for (const ch of listBotV2ReferencedChannels(cfg)) {
        const provider = parseBotChatChannel(ch)?.provider;
        if (provider) add(provider);
      }
    } catch {
      // Ignore malformed JSON
    }
  }

  for (const row of identityRows.results) {
    add(row.provider);
  }

  return [...providers].sort((left, right) => {
    const leftOrder = PREFERRED_PROVIDER_ORDER.get(left);
    const rightOrder = PREFERRED_PROVIDER_ORDER.get(right);
    if (leftOrder !== undefined && rightOrder !== undefined) return leftOrder - rightOrder;
    if (leftOrder !== undefined) return -1;
    if (rightOrder !== undefined) return 1;
    return left.localeCompare(right);
  });
}

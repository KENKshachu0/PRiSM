export const PLATFORM_BINDING_POLICY_KEY = "player.binding_policy";

export const NON_PLATFORM_IDENTITY_PROVIDERS = ["web-account", "aime", "cashier"] as const;

export const PLATFORM_PROVIDER_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;

export type PlatformBindingMode = "any" | "all";

export type PlatformBindingPolicy = {
  providers: string[];
  mode: PlatformBindingMode;
};

export const DEFAULT_PLATFORM_BINDING_POLICY: PlatformBindingPolicy = {
  providers: [],
  mode: "any",
};

const MAX_PLATFORM_BINDING_PROVIDERS = 20;

const NON_PLATFORM_PROVIDER_SET = new Set<string>(NON_PLATFORM_IDENTITY_PROVIDERS);

export function isSystemIdentityProvider(provider: string): boolean {
  return NON_PLATFORM_PROVIDER_SET.has(provider.trim().toLowerCase());
}

export function isValidPlatformBindingProvider(provider: string): boolean {
  const clean = provider.trim().toLowerCase();
  return PLATFORM_PROVIDER_PATTERN.test(clean) && !isSystemIdentityProvider(clean);
}

export function normalizePlatformBindingPolicy(raw: unknown): PlatformBindingPolicy {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { providers: [], mode: "any" };
  }
  const record = raw as Record<string, unknown>;
  const seen = new Set<string>();
  const providers: string[] = [];
  if (Array.isArray(record.providers)) {
    for (const item of record.providers) {
      if (typeof item !== "string") continue;
      const clean = item.trim().toLowerCase();
      if (!isValidPlatformBindingProvider(clean) || seen.has(clean)) continue;
      seen.add(clean);
      providers.push(clean);
      if (providers.length >= MAX_PLATFORM_BINDING_PROVIDERS) break;
    }
  }
  const mode: PlatformBindingMode =
    record.mode === "all" && providers.length > 0 ? "all" : "any";
  return { providers, mode };
}

export function parsePlatformBindingPolicyJson(
  raw: string | null | undefined,
): PlatformBindingPolicy {
  if (!raw || !raw.trim()) return { providers: [], mode: "any" };
  try {
    return normalizePlatformBindingPolicy(JSON.parse(raw));
  } catch {
    return { providers: [], mode: "any" };
  }
}

export type PlatformBindingEvaluation = {
  satisfied: boolean;
  boundPlatformProviders: string[];
  missingProviders: string[];
};

export function evaluatePlatformBinding(
  boundProviders: Iterable<string>,
  policy: PlatformBindingPolicy,
): PlatformBindingEvaluation {
  const seen = new Set<string>();
  const boundPlatformProviders: string[] = [];
  for (const raw of boundProviders) {
    const clean = raw.trim().toLowerCase();
    if (!clean || isSystemIdentityProvider(clean) || seen.has(clean)) continue;
    seen.add(clean);
    boundPlatformProviders.push(clean);
  }
  if (policy.providers.length === 0) {
    return {
      satisfied: boundPlatformProviders.length > 0,
      boundPlatformProviders,
      missingProviders: [],
    };
  }
  if (policy.mode === "all") {
    const missingProviders = policy.providers.filter((provider) => !seen.has(provider));
    return {
      satisfied: missingProviders.length === 0,
      boundPlatformProviders,
      missingProviders,
    };
  }
  const anyBound = policy.providers.some((provider) => seen.has(provider));
  return {
    satisfied: anyBound,
    boundPlatformProviders,
    missingProviders: anyBound ? [] : [...policy.providers],
  };
}

export function isBindingProviderAllowedForConfirmation(
  provider: string,
  policy: PlatformBindingPolicy,
): boolean {
  const clean = provider.trim().toLowerCase();
  if (!clean || isSystemIdentityProvider(clean)) return false;
  if (policy.providers.length === 0) return true;
  return policy.providers.includes(clean);
}

const PROVIDER_LABELS: Readonly<Record<string, { zh: string; en: string }>> = {
  qqbot: { zh: "QQ 官方机器人", en: "QQ Official Bot" },
  onebot: { zh: "OneBot / QQ", en: "OneBot / QQ" },
  qq: { zh: "QQ", en: "QQ" },
  discord: { zh: "Discord", en: "Discord" },
  telegram: { zh: "Telegram", en: "Telegram" },
  wechat: { zh: "微信", en: "WeChat" },
  kook: { zh: "KOOK", en: "KOOK" },
  lark: { zh: "飞书", en: "Lark" },
};

export function formatPlatformProviderLabel(
  provider: string,
  locale: "zh" | "en" = "zh",
): string {
  const clean = provider.trim().toLowerCase();
  const labels = PROVIDER_LABELS[clean];
  return labels ? labels[locale] : provider;
}

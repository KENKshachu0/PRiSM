import { describe, expect, it } from "bun:test";
import {
  DEFAULT_PLATFORM_BINDING_POLICY,
  NON_PLATFORM_IDENTITY_PROVIDERS,
  PLATFORM_BINDING_POLICY_KEY,
  evaluatePlatformBinding,
  formatPlatformProviderLabel,
  isBindingProviderAllowedForConfirmation,
  isSystemIdentityProvider,
  isValidPlatformBindingProvider,
  normalizePlatformBindingPolicy,
  parsePlatformBindingPolicyJson,
} from "../src/index";

describe("platform-binding-policy", () => {
  it("excludes system providers and validates platform provider identifiers", () => {
    expect(PLATFORM_BINDING_POLICY_KEY).toBe("player.binding_policy");
    expect(NON_PLATFORM_IDENTITY_PROVIDERS).toEqual(["web-account", "aime", "cashier"]);

    for (const sys of ["web-account", "aime", "cashier", " WEB-ACCOUNT ", "Cashier"]) {
      expect(isSystemIdentityProvider(sys)).toBe(true);
      expect(isValidPlatformBindingProvider(sys)).toBe(false);
    }

    for (const valid of ["qqbot", "onebot", "discord", "my_bot-1", " QQBot "]) {
      expect(isSystemIdentityProvider(valid)).toBe(false);
      expect(isValidPlatformBindingProvider(valid)).toBe(true);
    }

    for (const invalid of ["", "1bot", "bad:provider", "bad space", "*"]) {
      expect(isValidPlatformBindingProvider(invalid)).toBe(false);
    }
  });

  it("normalizes policy values, dedupes, caps at 20, and resets mode when providers is empty", () => {
    expect(normalizePlatformBindingPolicy(null)).toEqual(DEFAULT_PLATFORM_BINDING_POLICY);
    expect(normalizePlatformBindingPolicy([])).toEqual(DEFAULT_PLATFORM_BINDING_POLICY);
    expect(normalizePlatformBindingPolicy({ providers: ["web-account", "cashier"], mode: "all" })).toEqual({
      providers: [],
      mode: "any",
    });

    expect(
      normalizePlatformBindingPolicy({
        providers: [" QQBot ", "onebot", "qqbot", "aime", "invalid!", "discord"],
        mode: "all",
      }),
    ).toEqual({
      providers: ["qqbot", "onebot", "discord"],
      mode: "all",
    });

    expect(
      normalizePlatformBindingPolicy({
        providers: ["qqbot"],
        mode: "unknown",
      }),
    ).toEqual({
      providers: ["qqbot"],
      mode: "any",
    });

    const many = Array.from({ length: 25 }, (_, i) => `p${i}`);
    expect(normalizePlatformBindingPolicy({ providers: many, mode: "any" }).providers).toHaveLength(20);

    expect(parsePlatformBindingPolicyJson(null)).toEqual(DEFAULT_PLATFORM_BINDING_POLICY);
    expect(parsePlatformBindingPolicyJson("not-json")).toEqual(DEFAULT_PLATFORM_BINDING_POLICY);
    expect(parsePlatformBindingPolicyJson('{"providers":["QQBot"],"mode":"all"}')).toEqual({
      providers: ["qqbot"],
      mode: "all",
    });
  });

  it("evaluates empty, any, and all policies accurately while ignoring system providers", () => {
    expect(evaluatePlatformBinding(["web-account", "aime", "cashier"], DEFAULT_PLATFORM_BINDING_POLICY)).toEqual({
      satisfied: false,
      boundPlatformProviders: [],
      missingProviders: [],
    });

    expect(evaluatePlatformBinding(["web-account", "onebot", "onebot"], DEFAULT_PLATFORM_BINDING_POLICY)).toEqual({
      satisfied: true,
      boundPlatformProviders: ["onebot"],
      missingProviders: [],
    });

    const anyPolicy = { providers: ["qqbot", "discord"], mode: "any" as const };
    expect(evaluatePlatformBinding(["onebot", "cashier"], anyPolicy)).toEqual({
      satisfied: false,
      boundPlatformProviders: ["onebot"],
      missingProviders: ["qqbot", "discord"],
    });
    expect(evaluatePlatformBinding(["onebot", "discord"], anyPolicy)).toEqual({
      satisfied: true,
      boundPlatformProviders: ["onebot", "discord"],
      missingProviders: [],
    });

    const allPolicy = { providers: ["qqbot", "discord"], mode: "all" as const };
    expect(evaluatePlatformBinding(["qqbot"], allPolicy)).toEqual({
      satisfied: false,
      boundPlatformProviders: ["qqbot"],
      missingProviders: ["discord"],
    });
    expect(evaluatePlatformBinding(["qqbot", "discord"], allPolicy)).toEqual({
      satisfied: true,
      boundPlatformProviders: ["qqbot", "discord"],
      missingProviders: [],
    });
  });

  it("checks confirmation allowlist and formats provider labels", () => {
    expect(isBindingProviderAllowedForConfirmation("onebot", DEFAULT_PLATFORM_BINDING_POLICY)).toBe(true);
    expect(isBindingProviderAllowedForConfirmation("cashier", DEFAULT_PLATFORM_BINDING_POLICY)).toBe(false);
    expect(
      isBindingProviderAllowedForConfirmation("onebot", { providers: ["qqbot"], mode: "any" }),
    ).toBe(false);
    expect(
      isBindingProviderAllowedForConfirmation(" QQBot ", { providers: ["qqbot"], mode: "any" }),
    ).toBe(true);

    expect(formatPlatformProviderLabel("qqbot", "zh")).toBe("QQ 官方机器人");
    expect(formatPlatformProviderLabel("qqbot", "en")).toBe("QQ Official Bot");
    expect(formatPlatformProviderLabel("onebot", "zh")).toBe("OneBot / QQ");
    expect(formatPlatformProviderLabel("wechat", "en")).toBe("WeChat");
    expect(formatPlatformProviderLabel("custom_bot", "zh")).toBe("custom_bot");
  });
});

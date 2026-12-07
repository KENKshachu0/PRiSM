import { describe, expect, it } from "vitest";
import { Api } from "../../api";
import { describeItem, usersOfPlan } from "./PricingChanges";
import { versionMarks } from "./PricingVersions";
import { identityPricingDraft, moveIdentityPricingRule } from "./identity-pricing";

describe("resource group identity pricing editor", () => {
  it("sends ordered identity rules and the separate everyone fallback on create/update", async () => {
    const original = globalThis.fetch;
    const requests: Array<{ method: string | undefined; body: Record<string, unknown> }> = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      requests.push({ method: init?.method, body: JSON.parse(String(init?.body)) });
      return Response.json({ data: { resourceGroup: {} } });
    }) as typeof fetch;
    const identityPricingRules = [
      { identityGroupIds: ["staff"], pricingConfigId: null },
      { identityGroupIds: ["monthly", "annual"], pricingConfigId: "member" },
    ];
    try {
      const input = { shopId: "shop", name: "Arcade", defaultPricingConfigId: "standard", identityPricingRules };
      await Api.createResourceGroup(input);
      await Api.updateResourceGroup("arcade", input);
      expect(requests.map((request) => request.method)).toEqual(["POST", "PATCH"]);
      expect(requests.map((request) => request.body)).toEqual([input, input]);
    } finally {
      globalThis.fetch = original;
    }
  });
  it("includes identity-only plan usage without duplicating fallback usage", () => {
    expect(usersOfPlan({
      groups: { arcade: "member" }, resources: {}, tables: {},
      groupIdentityPricingRules: { arcade: [{ identityGroupIds: ["monthly"], pricingConfigId: "member" }],
        lounge: [{ identityGroupIds: ["monthly"], pricingConfigId: "member" }] },
    }, { plans: {}, resources: {}, groups: { arcade: "Arcade", lounge: "Lounge" } }, "member").groups).toEqual(["Arcade", "Lounge"]);
  });

  it("describes identity binding history and marks the group instead of a plan", () => {
    const item = { kind: "identity-binding-changed" as const, targetId: "arcade", from: [],
      to: [{ identityGroupIds: ["monthly"], pricingConfigId: null }] };
    const names = { plans: {}, resources: {}, groups: { arcade: "Arcade" } };
    const text = describeItem(item, names, (key, values) => key.replace(/\{(\w+)\}/g, (_, name) => String(values?.[name] ?? "")));
    expect(text).toContain("Arcade");
    expect(text).toContain("monthly");
    expect(text).toContain("不计费");
    const marks = versionMarks([item]);
    expect([...marks.bindings]).toEqual(["groups:arcade"]);
    expect(marks.plans.size).toBe(0);
  });

  it("shows identity group names in identity binding history, and the id when the name is unknown", () => {
    const item = { kind: "identity-binding-changed" as const, targetId: "arcade", from: [],
      to: [{ identityGroupIds: ["monthly", "gone"], pricingConfigId: null }] };
    const names = { plans: {}, resources: {}, groups: { arcade: "Arcade" }, identityGroups: { monthly: "月卡会员" } };
    const text = describeItem(item, names, (key, values) => key.replace(/\{(\w+)\}/g, (_, name) => String(values?.[name] ?? "")));
    expect(text).toContain("月卡会员 / gone");
    expect(text).not.toContain("monthly");
  });

  it("keeps legacy groups on the existing everyone fallback", () => {
    expect(identityPricingDraft()).toEqual([]);
  });

  it("copies existing ordered ANY selections and preserves explicit free pricing", () => {
    const saved = [{ identityGroupIds: ["monthly", "annual"], pricingConfigId: null }];
    const draft = identityPricingDraft(saved);
    expect(draft).toEqual(saved);
    draft[0]!.identityGroupIds.push("staff");
    expect(saved[0]!.identityGroupIds).toEqual(["monthly", "annual"]);
  });

  it("moves priority without changing identities or the free plan", () => {
    const rules = [
      { identityGroupIds: ["staff"], pricingConfigId: null },
      { identityGroupIds: ["monthly", "annual"], pricingConfigId: "member" },
    ];
    const moved = moveIdentityPricingRule(rules, 1, -1);
    expect(moved).toEqual([rules[1], rules[0]]);
    expect(moveIdentityPricingRule(moved, 0, 1)).toEqual(rules);
    expect(rules[0]!.identityGroupIds).toEqual(["staff"]);
    expect(moveIdentityPricingRule(rules, 0, -1)).toBe(rules);
    expect(moveIdentityPricingRule(rules, 1, 1)).toBe(rules);
  });
});

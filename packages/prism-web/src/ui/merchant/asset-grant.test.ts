import { describe, expect, it } from "bun:test";
import { assetGrantPayload, type AssetGrantInput } from "./asset-grant";

const now = new Date("2026-12-02T09:00:00Z");
const pass: AssetGrantInput = { assetType: "pass", assetCode: "monthly", amount: 1, operation: "grant", validity: "days", days: 30 };

describe("manual asset grants", () => {
  it("issues a 30-day pass with an independent absolute expiry", () => {
    expect(assetGrantPayload(pass, now)).toMatchObject({ amount: 1, mergeStrategy: "stack", durationMs: undefined, expiresAt: "2027-01-01T09:00:00.000Z" });
  });
  it("renews one pass by extending duration rather than increasing quantity", () => {
    expect(assetGrantPayload({ ...pass, operation: "renew" }, now)).toMatchObject({ amount: 1, mergeStrategy: "extend-time", durationMs: 30 * 86_400_000 });
  });
  it("keeps permanent grants explicit", () => {
    expect(assetGrantPayload({ ...pass, assetType: "ticket", amount: 3, validity: "permanent" }, now)).toMatchObject({ amount: 3, expiresAt: null, durationMs: undefined, mergeStrategy: "stack" });
  });
  it("converts exact browser-local dates to an absolute ISO timestamp", () => {
    const local = "2027-01-02T12:30";
    expect(assetGrantPayload({ ...pass, validity: "exact", expiresAtLocal: local }, now).expiresAt).toBe(new Date(local).toISOString());
  });
  it("rejects invalid quantities and durations", () => {
    for (const amount of [0, -1, NaN, 2]) expect(() => assetGrantPayload({ ...pass, amount }, now)).toThrow();
    for (const days of [0, -1, 1.5, NaN, Infinity, 1e100]) expect(() => assetGrantPayload({ ...pass, days }, now)).toThrow("有效天数必须为正整数");
  });
  it("rejects past or invalid exact expiry and invalid renewal modes", () => {
    for (const expiresAtLocal of ["", "not-a-date", "2026-01-01T12:00"])
      expect(() => assetGrantPayload({ ...pass, validity: "exact", expiresAtLocal }, now)).toThrow("到期时间必须晚于当前时间");
    expect(() => assetGrantPayload({ ...pass, operation: "renew", validity: "permanent" }, now)).toThrow();
    expect(() => assetGrantPayload({ ...pass, operation: "renew", assetType: "currency" }, now)).toThrow();
    expect(() => assetGrantPayload({ ...pass, assetCode: "" }, now)).toThrow("请选择资产");
  });
});

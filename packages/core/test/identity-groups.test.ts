import { describe, expect, it } from "bun:test";
import { identityGroupIdsOf, type IdentityGroup } from "../src/index";

const groups: IdentityGroup[] = [
  { id: "member", name: "会员", assets: [{ type: "pass", code: "month" }, { type: "pass", code: "year" }] },
  { id: "staff", name: "员工", assets: [{ type: "ticket", code: "staff-card" }] },
  { id: "empty", name: "空", assets: [] },
];
const held = (...keys: string[]) => keys.map((key) => {
  const [assetType, assetCode] = key.split(":") as [string, string];
  return { assetType, assetCode };
});

describe("identity groups", () => {
  it("puts a player in every group they hold any one asset of", () => {
    expect([...identityGroupIdsOf(groups, held("pass:year"))]).toEqual(["member"]);
    expect([...identityGroupIdsOf(groups, held("pass:month", "ticket:staff-card"))]).toEqual(["member", "staff"]);
  });

  it("matches the asset's type and code together, and no group without assets", () => {
    expect(identityGroupIdsOf(groups, held("ticket:month", "pass:staff-card")).size).toBe(0);
    expect(identityGroupIdsOf(groups, []).size).toBe(0);
  });
});

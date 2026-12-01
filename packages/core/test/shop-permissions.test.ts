import { describe, expect, it } from "bun:test";
import {
  ALL_READ_PERMISSIONS,
  ALL_STAFF_PERMISSIONS,
  deriveLegacyBillingRole,
  hasAnyShopPermission,
  hasShopPermission,
  matchingShopPermissionPreset,
  normalizeShopPermissions,
  parseShopPermissionsJson,
  permissionsForLegacyBillingRole,
  permissionsForPreset,
  toggleShopPermission,
} from "../src/index";

describe("shop permissions", () => {
  it("expands transitive implied permissions and keeps canonical ordering", () => {
    expect(normalizeShopPermissions(["sessions.override", "unknown.key", "resources.operate"])).toEqual([
      "sessions.read",
      "sessions.operate",
      "sessions.override",
      "resources.read",
      "resources.operate",
    ]);
  });

  it("toggles prerequisites on when enabling and dependents off when disabling", () => {
    const enabled = toggleShopPermission([], "sessions.override", true);
    expect(enabled).toEqual(["sessions.read", "sessions.operate", "sessions.override"]);

    const disabledMid = toggleShopPermission(enabled, "sessions.operate", false);
    expect(disabledMid).toEqual(["sessions.read"]);

    const disabledRoot = toggleShopPermission(enabled, "sessions.read", false);
    expect(disabledRoot).toEqual([]);
  });

  it("parses stored JSON safely and tolerates invalid payloads", () => {
    expect(parseShopPermissionsJson(null)).toEqual([]);
    expect(parseShopPermissionsJson("not-json")).toEqual([]);
    expect(parseShopPermissionsJson("{}")).toEqual([]);
    expect(parseShopPermissionsJson(JSON.stringify(["players.balance", 123]))).toEqual([
      "players.read",
      "players.balance",
    ]);
  });

  it("matches presets and derives legacy billing roles accurately", () => {
    expect(matchingShopPermissionPreset([])).toBe("none");
    expect(matchingShopPermissionPreset(ALL_READ_PERMISSIONS)).toBe("viewer");
    expect(matchingShopPermissionPreset(ALL_STAFF_PERMISSIONS)).toBe("manager");
    expect(matchingShopPermissionPreset(permissionsForPreset("cashier"))).toBe("cashier");
    expect(matchingShopPermissionPreset(permissionsForPreset("operator"))).toBe("operator");
    expect(matchingShopPermissionPreset(["players.read"])).toBe("custom");

    expect(deriveLegacyBillingRole(true, [])).toBe("owner");
    expect(deriveLegacyBillingRole(false, [])).toBe("none");
    expect(deriveLegacyBillingRole(false, ["players.read", "audit.read"])).toBe("viewer");
    expect(deriveLegacyBillingRole(false, ["resources.operate"])).toBe("manager");

    expect(permissionsForLegacyBillingRole("manager")).toEqual([...ALL_STAFF_PERMISSIONS]);
    expect(permissionsForLegacyBillingRole("viewer")).toEqual([...ALL_READ_PERMISSIONS]);
    expect(permissionsForLegacyBillingRole("none")).toEqual([]);
  });

  it("checks owner bypass and granular permissions", () => {
    const owner = { isOwner: true, permissions: new Set<never>() };
    const cashier = { isOwner: false, permissions: new Set(permissionsForPreset("cashier")) };

    expect(hasShopPermission(owner, "players.balance")).toBe(true);
    expect(hasShopPermission(cashier, "sessions.operate")).toBe(true);
    expect(hasShopPermission(cashier, "sessions.override")).toBe(false);
    expect(hasShopPermission(cashier, "players.balance")).toBe(false);
    expect(hasAnyShopPermission(cashier, ["reports.read", "orders.read"])).toBe(true);
    expect(hasAnyShopPermission(cashier, ["reports.read", "pricing.read"])).toBe(false);
  });
});

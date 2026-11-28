export const MCP_READ_PERMISSIONS = [
  "read:players",
  "read:billing",
  "read:reports",
  "read:resources",
  "manage:authorizations",
] as const;

export const MCP_WRITE_PERMISSIONS = [
  "write:players",
  "write:sessions",
  "write:billing",
  "write:resources",
  "write:devices",
] as const;

export const ALL_MCP_PERMISSIONS = [
  ...MCP_READ_PERMISSIONS,
  ...MCP_WRITE_PERMISSIONS,
] as const;

export type McpReadPermission = (typeof MCP_READ_PERMISSIONS)[number];
export type McpWritePermission = (typeof MCP_WRITE_PERMISSIONS)[number];
export type McpPermission = (typeof ALL_MCP_PERMISSIONS)[number];
export type McpPermissionRisk = "low" | "medium" | "high" | "critical";

export type McpPermissionDefinition = {
  id: McpPermission;
  group: "read" | "write";
  requiredScope: "prism:read" | "prism:write";
  risk: McpPermissionRisk;
  title: { zh: string; en: string };
  description: { zh: string; en: string };
  tools: readonly string[];
};

export const MCP_PERMISSION_DEFINITIONS: readonly McpPermissionDefinition[] = [
  {
    id: "read:players",
    group: "read",
    requiredScope: "prism:read",
    risk: "low",
    title: { zh: "玩家与资产查看", en: "Players & live sessions" },
    description: {
      zh: "查看在店与全部玩家、余额与资产流水、场次历史与结账预览。",
      en: "Read live and registered players, wallet balances, asset ledgers, visit sessions, and checkout previews.",
    },
    tools: [
      "list_live_players",
      "preview_checkout",
      "list_players",
      "get_player",
      "get_player_assets",
      "list_player_sessions",
      "get_player_session",
      "list_player_redemptions",
      "list_player_checkouts",
      "list_active_sessions",
      "list_roster",
      "preview_session_change",
    ],
  },
  {
    id: "read:billing",
    group: "read",
    requiredScope: "prism:read",
    risk: "low",
    title: { zh: "计费、商品与礼物查看", en: "Billing, catalog & gifts" },
    description: {
      zh: "查看计费方案、调价计划与模拟计费，以及商品、订单和礼物定义。",
      en: "Read pricing plans, scheduled price changes, billing simulations, business items, orders, and gifts.",
    },
    tools: [
      "list_asset_definitions",
      "list_pricing_effects",
      "list_pricing_configs",
      "list_pricing_changes",
      "get_pricing_change",
      "simulate_billing",
      "list_presents",
      "list_redemption_codes",
      "list_business_items",
      "list_business_orders",
    ],
  },
  {
    id: "read:reports",
    group: "read",
    requiredScope: "prism:read",
    risk: "low",
    title: { zh: "账单、报表与操作记录", en: "Bills, reports & audit logs" },
    description: {
      zh: "查看营业汇总、趋势分析、已结账账单、结算明细与操作日志。",
      en: "Read revenue summaries, analytics, settled bills, settlements, and shop operation history.",
    },
    tools: [
      "get_reports_summary",
      "get_reports_analytics",
      "list_checkouts",
      "get_checkout",
      "list_report_players",
      "list_settlements",
      "list_operation_events",
    ],
  },
  {
    id: "read:resources",
    group: "read",
    requiredScope: "prism:read",
    risk: "low",
    title: { zh: "店铺、资源与设备状态", en: "Shop, resources & devices" },
    description: {
      zh: "查看店铺设置、机台与门禁资源、占用情况、设备状态和边缘节点。",
      en: "Read shop info, resources, resource groups, occupancy, device states, connections, and edge nodes.",
    },
    tools: [
      "get_shop_info",
      "list_resources",
      "list_resource_groups",
      "list_resource_occupancy",
      "list_occupancy_history",
      "list_device_states",
      "list_machine_connections",
      "list_nodes",
    ],
  },
  {
    id: "manage:authorizations",
    group: "read",
    requiredScope: "prism:read",
    risk: "medium",
    title: { zh: "MCP 授权自管理", en: "MCP authorization management" },
    description: {
      zh: "允许该应用查询并主动撤销你的 MCP 授权记录。",
      en: "Allow this client to inspect and revoke your MCP authorizations.",
    },
    tools: ["list_mcp_authorizations", "revoke_mcp_authorization"],
  },
  {
    id: "write:players",
    group: "write",
    requiredScope: "prism:write",
    risk: "high",
    title: { zh: "玩家、余额与资产变更", en: "Players, wallet & assets" },
    description: {
      zh: "新建或启停玩家、绑定身份，并调整余额、资产发放与报表选项。",
      en: "Create/disable players, bind platform identities, adjust wallet balances, and grant or adjust assets.",
    },
    tools: [
      "create_player",
      "set_player_status",
      "bind_player_identity",
      "unbind_player_identity",
      "adjust_wallet",
      "grant_player_assets",
      "adjust_player_assets",
      "set_player_report_options",
    ],
  },
  {
    id: "write:sessions",
    group: "write",
    requiredScope: "prism:write",
    risk: "high",
    title: { zh: "场次、结账与前台收银", en: "Sessions, checkout & cashier" },
    description: {
      zh: "开始与结束场次、确认结账、改价或充值结账、归档账单及前台收款。",
      en: "Start/stop sessions, confirm/override/recharge checkouts, archive bills, and run cashier visits.",
    },
    tools: [
      "start_player_session",
      "stop_player_session",
      "checkout_player",
      "override_player_checkout",
      "recharge_and_checkout_player",
      "checkout_all_players",
      "set_checkout_archived",
      "register_cashier_profile",
      "start_cashier_visit",
      "settle_cashier_checkout",
    ],
  },
  {
    id: "write:billing",
    group: "write",
    requiredScope: "prism:write",
    risk: "high",
    title: { zh: "计费方案、商品与兑换管理", en: "Pricing, catalog & redemptions" },
    description: {
      zh: "管理资产定义、计费效果、计费规则与调价、礼物兑换码及商品订单。",
      en: "Manage asset definitions, pricing effects, pricing plans, scheduled changes, presents, codes, and orders.",
    },
    tools: [
      "save_asset_definition",
      "archive_asset_definition",
      "restore_asset_definition",
      "save_pricing_effect",
      "archive_pricing_effect",
      "restore_pricing_effect",
      "create_pricing_config",
      "update_pricing_config",
      "archive_pricing_config",
      "restore_pricing_config",
      "save_pricing_change",
      "cancel_pricing_change",
      "apply_pricing_change",
      "create_present",
      "archive_present",
      "restore_present",
      "create_redemption_code",
      "create_redemption_code_batch",
      "revoke_redemption_code",
      "create_business_item",
      "archive_business_item",
      "restore_business_item",
      "fulfill_business_order",
      "cancel_business_order",
    ],
  },
  {
    id: "write:resources",
    group: "write",
    requiredScope: "prism:write",
    risk: "high",
    title: { zh: "店铺设置与资源管理", en: "Shop settings & resources" },
    description: {
      zh: "修改店铺入场与报表设置，并创建、修改或删除资源与资源组。",
      en: "Update shop and report settings, and create, edit, or delete resources and resource groups.",
    },
    tools: [
      "update_shop_settings",
      "set_report_settings",
      "create_resource",
      "update_resource",
      "delete_resource",
      "create_resource_group",
      "update_resource_group",
      "delete_resource_group",
    ],
  },
  {
    id: "write:devices",
    group: "write",
    requiredScope: "prism:write",
    risk: "critical",
    title: { zh: "实体设备控制", en: "Physical device control" },
    description: {
      zh: "直接向店内资源发送电源、门禁、投币、读卡、按键、空调或入座控制指令。",
      en: "Send power, door, coin, card, key, climate, or table commands directly to physical shop devices.",
    },
    tools: ["request_device_action"],
  },
];

const permissionSet = new Set<string>(ALL_MCP_PERMISSIONS);
const writePermissionSet = new Set<string>(MCP_WRITE_PERMISSIONS);
const permissionOrder = new Map<McpPermission, number>(
  ALL_MCP_PERMISSIONS.map((permission, index) => [permission, index]),
);

export const MCP_TOOL_PERMISSION_MAP: Readonly<
  Record<string, McpPermission | "write:any" | "always">
> = Object.freeze({
  list_authorized_shops: "always",
  ...Object.fromEntries(
    MCP_PERMISSION_DEFINITIONS.flatMap((def) =>
      def.tools.map((tool) => [tool, def.id] as const),
    ),
  ),
  get_operation_status: "write:any",
});

export function isMcpPermission(value: string): value is McpPermission {
  return permissionSet.has(value);
}

export function isWritePermission(permission: McpPermission): boolean {
  return writePermissionSet.has(permission);
}

export function hasWritePermission(
  permissions: ReadonlySet<McpPermission> | readonly McpPermission[],
): boolean {
  for (const permission of permissions) {
    if (writePermissionSet.has(permission)) return true;
  }
  return false;
}

export function parseScopes(scope: string): Set<string> {
  return new Set(
    scope
      .split(/\s+/)
      .map((item) => item.trim())
      .filter(Boolean),
  );
}

export function formatScopes(scopes: Iterable<string>): string {
  const present = new Set(scopes);
  const ordered: string[] = [];
  for (const candidate of ["prism:read", "prism:write", "offline_access"]) {
    if (present.has(candidate)) ordered.push(candidate);
  }
  return ordered.join(" ") || "prism:read";
}

export function allowedPermissionsForScope(
  scope: string,
  canWriteRole = true,
): McpPermission[] {
  const scopes = parseScopes(scope);
  const allowWrite = scopes.has("prism:write") && canWriteRole;
  return allowWrite ? [...ALL_MCP_PERMISSIONS] : [...MCP_READ_PERMISSIONS];
}

export function defaultPermissionsForScope(scope: string): McpPermission[] {
  return allowedPermissionsForScope(scope, true);
}

export function normalizePermissions(
  raw: readonly string[],
  ceilingScope: string,
  canWriteRole = true,
): McpPermission[] {
  const allowed = new Set<McpPermission>(
    allowedPermissionsForScope(ceilingScope, canWriteRole),
  );
  const chosen = new Set<McpPermission>();
  for (const item of raw) {
    if (isMcpPermission(item) && allowed.has(item)) {
      chosen.add(item);
    }
  }
  return [...chosen].sort(
    (a, b) => (permissionOrder.get(a) ?? 0) - (permissionOrder.get(b) ?? 0),
  );
}

export function parseStoredPermissions(
  permissionsJson: string | null | undefined,
  fallbackScope: string,
): McpPermission[] {
  if (permissionsJson) {
    try {
      const parsed = JSON.parse(permissionsJson);
      if (Array.isArray(parsed)) {
        return normalizePermissions(
          parsed.filter((item): item is string => typeof item === "string"),
          fallbackScope,
          true,
        );
      }
    } catch {
      // Fall back to scope defaults when stored metadata is unreadable.
    }
  }
  return defaultPermissionsForScope(fallbackScope);
}

export function deriveEffectiveScope(
  requestedScope: string,
  permissions: readonly McpPermission[],
  offlineAccess: boolean,
): string {
  const requested = parseScopes(requestedScope);
  const scopes = new Set<string>(["prism:read"]);
  if (requested.has("prism:write") && hasWritePermission(permissions)) {
    scopes.add("prism:write");
  }
  if (requested.has("offline_access") && offlineAccess) {
    scopes.add("offline_access");
  }
  return formatScopes(scopes);
}

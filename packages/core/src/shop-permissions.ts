export const SHOP_PERMISSIONS = [
  "sessions.read",
  "sessions.operate",
  "sessions.override",
  "players.read",
  "players.manage",
  "players.balance",
  "orders.read",
  "orders.manage",
  "resources.read",
  "resources.operate",
  "resources.manage",
  "pricing.read",
  "pricing.manage",
  "assets.read",
  "assets.manage",
  "reports.read",
  "reports.manage",
  "audit.read",
] as const;

export type ShopPermission = (typeof SHOP_PERMISSIONS)[number];

export type ShopPermissionDefinition = {
  id: ShopPermission;
  group: ShopPermissionGroupId;
  label: string;
  description: string;
  readOnly: boolean;
  sensitive?: boolean;
  implies: readonly ShopPermission[];
};

export type ShopPermissionGroupId =
  | "sessions"
  | "players"
  | "orders"
  | "resources"
  | "pricing"
  | "assets"
  | "reports";

export type ShopPermissionGroup = {
  id: ShopPermissionGroupId;
  label: string;
  description: string;
  permissions: readonly ShopPermissionDefinition[];
};

export const SHOP_PERMISSION_DEFINITIONS: readonly ShopPermissionDefinition[] = [
  {
    id: "sessions.read",
    group: "sessions",
    label: "查看在店与场次",
    description: "查看在店玩家、当前场次与预计费用。",
    readOnly: true,
    implies: [],
  },
  {
    id: "sessions.operate",
    group: "sessions",
    label: "场次与前台收银",
    description: "开始/结束场次、确认结账、前台收银建档与收款、批量结账。",
    readOnly: false,
    implies: ["sessions.read"],
  },
  {
    id: "sessions.override",
    group: "sessions",
    label: "结账改价与快捷充值",
    description: "结账时手动覆盖金额或在结账界面快捷充值。",
    readOnly: false,
    sensitive: true,
    implies: ["sessions.operate"],
  },
  {
    id: "players.read",
    group: "players",
    label: "查看玩家与账目",
    description: "查看玩家列表、资料、持仓、余额流水、历史账单与身份绑定。",
    readOnly: true,
    implies: [],
  },
  {
    id: "players.manage",
    group: "players",
    label: "管理玩家资料与身份",
    description: "新建或启停玩家、绑定/解绑身份、调整玩家选项与统计排除。",
    readOnly: false,
    implies: ["players.read"],
  },
  {
    id: "players.balance",
    group: "players",
    label: "调整余额与发放资产",
    description: "直接调整玩家余额、发放或扣减玩家资产持仓。",
    readOnly: false,
    sensitive: true,
    implies: ["players.read"],
  },
  {
    id: "orders.read",
    group: "orders",
    label: "查看充值与小卖铺订单",
    description: "查看自助充值订单、小卖铺订单与支付凭证截图。",
    readOnly: true,
    implies: [],
  },
  {
    id: "orders.manage",
    group: "orders",
    label: "审核订单与库存管理",
    description: "审核通过/驳回充值订单、发货/履约并调整小卖铺库存。",
    readOnly: false,
    sensitive: true,
    implies: ["orders.read"],
  },
  {
    id: "resources.read",
    group: "resources",
    label: "查看资源与设备状态",
    description: "查看机台、门禁、空调、桌游桌、资源组、节点与设备状态。",
    readOnly: true,
    implies: [],
  },
  {
    id: "resources.operate",
    group: "resources",
    label: "控制实体设备",
    description: "远程开关机、开门、投币、读卡、按键、调空调、开桌及宿主机命令。",
    readOnly: false,
    sensitive: true,
    implies: ["resources.read"],
  },
  {
    id: "resources.manage",
    group: "resources",
    label: "配置资源与硬件连接",
    description: "增删改资源与资源组、管理节点/HA/门锁凭据及设备全局设置。",
    readOnly: false,
    sensitive: true,
    implies: ["resources.read"],
  },
  {
    id: "pricing.read",
    group: "pricing",
    label: "查看计费方案",
    description: "查看计费规则、定时调价计划、资源计费绑定及使用模拟器。",
    readOnly: true,
    implies: [],
  },
  {
    id: "pricing.manage",
    group: "pricing",
    label: "管理计费方案",
    description: "新建/修改/归档计费方案、安排定时调价与修改资源计费绑定。",
    readOnly: false,
    implies: ["pricing.read"],
  },
  {
    id: "assets.read",
    group: "assets",
    label: "查看资产与商店",
    description: "查看资产定义、计费效果、礼物、兑换码、自助商店与身份组。",
    readOnly: true,
    implies: [],
  },
  {
    id: "assets.manage",
    group: "assets",
    label: "管理资产与商店",
    description: "管理资产、计费效果、礼物、发码/作废兑换码、配置自助商店与收款码、管理身份组。",
    readOnly: false,
    implies: ["assets.read"],
  },
  {
    id: "reports.read",
    group: "reports",
    label: "查看经营报表与账单",
    description: "查看营收趋势、经营统计、历史结账账单与导出报表。",
    readOnly: true,
    implies: [],
  },
  {
    id: "reports.manage",
    group: "reports",
    label: "管理账单归档与统计口径",
    description: "归档/恢复历史账单，并修改有效在店时长等经营统计口径。",
    readOnly: false,
    implies: ["reports.read"],
  },
  {
    id: "audit.read",
    group: "reports",
    label: "查看操作与审计日志",
    description: "检索全店操作记录、审计事件与登录日志。",
    readOnly: true,
    implies: [],
  },
];

const GROUP_META: readonly { id: ShopPermissionGroupId; label: string; description: string }[] = [
  { id: "sessions", label: "场次与收银", description: "在店状态、场次启停、结账与前台收银" },
  { id: "players", label: "玩家与余额", description: "玩家档案、身份绑定、余额与资产持仓" },
  { id: "orders", label: "订单审核", description: "自助充值审核、小卖铺订单与库存" },
  { id: "resources", label: "设备与资源", description: "机台、门禁、空调、桌游桌与硬件连接" },
  { id: "pricing", label: "计费方案", description: "计费规则、定时调价与计费模拟" },
  { id: "assets", label: "资产与商品", description: "资产定义、礼物、兑换码、自助商店与身份组" },
  { id: "reports", label: "报表与审计", description: "经营报表、历史账单与全店操作日志" },
];

export const SHOP_PERMISSION_GROUPS: readonly ShopPermissionGroup[] = GROUP_META.map((group) => ({
  ...group,
  permissions: SHOP_PERMISSION_DEFINITIONS.filter((item) => item.group === group.id),
}));

const definitionById = new Map<ShopPermission, ShopPermissionDefinition>(
  SHOP_PERMISSION_DEFINITIONS.map((def) => [def.id, def]),
);
const permissionOrder = new Map<ShopPermission, number>(
  SHOP_PERMISSIONS.map((perm, index) => [perm, index]),
);
const permissionSet = new Set<string>(SHOP_PERMISSIONS);

export const ALL_STAFF_PERMISSIONS: readonly ShopPermission[] = [...SHOP_PERMISSIONS];
export const ALL_READ_PERMISSIONS: readonly ShopPermission[] = SHOP_PERMISSION_DEFINITIONS
  .filter((def) => def.readOnly)
  .map((def) => def.id);
export const WRITE_SHOP_PERMISSIONS: ReadonlySet<ShopPermission> = new Set(
  SHOP_PERMISSION_DEFINITIONS.filter((def) => !def.readOnly).map((def) => def.id),
);

export type ShopPermissionPresetId = "none" | "viewer" | "cashier" | "operator" | "manager";

export type ShopPermissionPreset = {
  id: ShopPermissionPresetId;
  label: string;
  description: string;
  permissions: readonly ShopPermission[];
};

export function isShopPermission(value: unknown): value is ShopPermission {
  return typeof value === "string" && permissionSet.has(value);
}

function expandImplied(perm: ShopPermission, target: Set<ShopPermission>): void {
  if (target.has(perm)) return;
  target.add(perm);
  const def = definitionById.get(perm);
  if (!def) return;
  for (const implied of def.implies) {
    expandImplied(implied, target);
  }
}

/** Deduplicates, filters unknown keys, adds implied prerequisites, and sorts in canonical order. */
export function normalizeShopPermissions(raw: Iterable<string>): ShopPermission[] {
  const expanded = new Set<ShopPermission>();
  for (const item of raw) {
    if (isShopPermission(item)) expandImplied(item, expanded);
  }
  return [...expanded].sort((a, b) => (permissionOrder.get(a) ?? 0) - (permissionOrder.get(b) ?? 0));
}

export function parseShopPermissionsJson(json: string | null | undefined): ShopPermission[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    return normalizeShopPermissions(parsed.filter((item): item is string => typeof item === "string"));
  } catch {
    return [];
  }
}

function directDependentsOf(perm: ShopPermission): ShopPermission[] {
  return SHOP_PERMISSION_DEFINITIONS.filter((def) => def.implies.includes(perm)).map((def) => def.id);
}

/** Toggles one permission while keeping prerequisite/dependent invariants intact. */
export function toggleShopPermission(
  current: readonly ShopPermission[],
  perm: ShopPermission,
  enabled: boolean,
): ShopPermission[] {
  const next = new Set<ShopPermission>(normalizeShopPermissions(current));
  if (enabled) {
    expandImplied(perm, next);
  } else {
    const removeQueue: ShopPermission[] = [perm];
    while (removeQueue.length > 0) {
      const target = removeQueue.pop()!;
      if (!next.delete(target)) continue;
      for (const dependent of directDependentsOf(target)) {
        if (next.has(dependent)) removeQueue.push(dependent);
      }
    }
  }
  return normalizeShopPermissions(next);
}

export const SHOP_PERMISSION_PRESETS: readonly ShopPermissionPreset[] = [
  {
    id: "none",
    label: "无权限",
    description: "仅保留成员关系，不开放后台任何功能。",
    permissions: [],
  },
  {
    id: "viewer",
    label: "仅查看",
    description: "可查看在店、玩家、订单、资源、计费、资产、报表与日志，不可修改或控制设备。",
    permissions: normalizeShopPermissions(ALL_READ_PERMISSIONS),
  },
  {
    id: "cashier",
    label: "前台收银",
    description: "日常值班：在店场次与前台收银、查看玩家、审核订单与库存、控制实体设备。",
    permissions: normalizeShopPermissions([
      "sessions.operate",
      "players.read",
      "orders.manage",
      "resources.operate",
    ]),
  },
  {
    id: "operator",
    label: "设备运维",
    description: "机台、门锁、节点、HA 连接的配置与遥控，以及查看操作日志。",
    permissions: normalizeShopPermissions([
      "resources.operate",
      "resources.manage",
      "audit.read",
    ]),
  },
  {
    id: "manager",
    label: "全权店长",
    description: "除负责人专属设置外的全部日常经营与配置权限。",
    permissions: normalizeShopPermissions(ALL_STAFF_PERMISSIONS),
  },
];

const presetById = new Map<ShopPermissionPresetId, ShopPermissionPreset>(
  SHOP_PERMISSION_PRESETS.map((preset) => [preset.id, preset]),
);

export function permissionsForPreset(id: ShopPermissionPresetId): ShopPermission[] {
  return [...(presetById.get(id)?.permissions ?? [])];
}

export function matchingShopPermissionPreset(
  permissions: readonly ShopPermission[],
): ShopPermissionPresetId | "custom" {
  const normalized = normalizeShopPermissions(permissions);
  const key = normalized.join(",");
  for (const preset of SHOP_PERMISSION_PRESETS) {
    if (preset.permissions.join(",") === key) return preset.id;
  }
  return "custom";
}

export function hasWriteShopPermission(permissions: Iterable<ShopPermission>): boolean {
  for (const perm of permissions) {
    if (WRITE_SHOP_PERMISSIONS.has(perm)) return true;
  }
  return false;
}

export function deriveLegacyBillingRole(
  isOwner: boolean,
  permissions: Iterable<ShopPermission>,
): "owner" | "manager" | "viewer" | "none" {
  if (isOwner) return "owner";
  const list = [...permissions];
  if (list.length === 0) return "none";
  return hasWriteShopPermission(list) ? "manager" : "viewer";
}

export function permissionsForLegacyBillingRole(
  role: "owner" | "manager" | "viewer" | "none",
): ShopPermission[] {
  if (role === "owner" || role === "manager") return permissionsForPreset("manager");
  if (role === "viewer") return permissionsForPreset("viewer");
  return [];
}

export function shopPermissionLabel(perm: ShopPermission): string {
  return definitionById.get(perm)?.label ?? perm;
}

export function hasShopPermission(
  access: { isOwner: boolean; permissions: ReadonlySet<ShopPermission> },
  perm: ShopPermission,
): boolean {
  return access.isOwner || access.permissions.has(perm);
}

export function hasAnyShopPermission(
  access: { isOwner: boolean; permissions: ReadonlySet<ShopPermission> },
  perms: readonly ShopPermission[],
): boolean {
  if (access.isOwner) return true;
  return perms.some((perm) => access.permissions.has(perm));
}

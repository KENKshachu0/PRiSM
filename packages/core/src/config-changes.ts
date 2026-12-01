/**
 * What of a shop's setup is changed through events: each entity is a row someone edits. A change is that row before and after;
 * what the event keeps saying of it is which fields differ. A secret is kept as `***`, whatever it was.
 */
import { configShape, type LooseRule, type LooseShape } from "./config-shapes";
import { MASKED } from "./effect-declarations";

export type ConfigEntity = "resource" | "capability" | "resource_group" | "node" | "api_token" | "ha_connection" | "location_settings"
  | "pricing_plan" | "pricing_effect" | "asset_definition" | "present" | "redeem_code" | "gift_offer" | "shop" | "billing_settings" | "identity_group" | "shop_setting";

/** A row's columns as stored. A column left out of `after` is not touched. */
export type ConfigRow = Readonly<Record<string, string | number | null>>;

export type ConfigAction = "created" | "updated" | "deleted";

/**
 * One field that differs. `from` and `to` are left out where the side does not exist or is too big (`big`). A secret's are
 * `***`; one recorded before they were kept has neither.
 */
export type ConfigFieldChange = { field: string; from?: unknown; to?: unknown; secret?: true; big?: true };

/** The longest value, as JSON, an event keeps of one side of a field: its row has to stay within what the database takes. */
const MAX_KEPT_LENGTH = 32_000;

type ConfigField = {
  /** How the log names it. */
  label: string;
  /** Said only to have changed. */
  secret?: boolean;
  /** A yes or no kept as 1 or 0. */
  flag?: boolean;
  /** An id nobody reads: the log names the field and no values. */
  ref?: boolean;
  /** Too much to read or keep, such as a picture: said only to have changed. */
  opaque?: boolean;
  /** An amount kept in hundredths. */
  money?: boolean;
  /** What the log says for each stored value. */
  words?: Readonly<Record<string, string>>;
  /** JSON, compared down to this many object keys. `0` compares it whole; left out, the column is plain. */
  json?: number;
};

/** The columns an event tells of. A column not listed is bookkeeping, such as when the row was written. */
export const configEntities: Readonly<Record<ConfigEntity, { label: string; fields: Readonly<Record<string, ConfigField>> }>> = {
  resource: {
    label: "资源",
    fields: {
      name: { label: "名称" },
      enabled: { label: "启用", flag: true },
      kind: { label: "类型" },
      aliases_json: { label: "别名", json: 0 },
      resource_group_id: { label: "资源组", ref: true },
      pricing_config_override_id: { label: "单独计费方案", ref: true },
      capacity: { label: "容量" },
      occupancy_minutes: { label: "占用分钟数" },
    },
  },
  capability: {
    label: "能力",
    fields: {
      config_json: { label: "设置", json: 1 },
      secret_json: { label: "密钥", secret: true },
      credential_hash: { label: "接入凭据", secret: true },
    },
  },
  resource_group: {
    label: "资源组",
    fields: {
      name: { label: "名称" },
      enabled: { label: "启用", flag: true },
      default_pricing_config_id: { label: "默认计费方案", ref: true },
    },
  },
  node: {
    label: "硬件节点",
    fields: {
      kind: { label: "类型" },
      name: { label: "名称" },
      enabled: { label: "启用", flag: true },
      channel: { label: "通道", secret: true },
      credential_hash: { label: "接入凭据", secret: true },
      config_json: { label: "设置", json: 1 },
    },
  },
  api_token: {
    label: "接入密钥",
    fields: {
      label: { label: "名称" },
      role: { label: "用途" },
      status: { label: "状态", words: { active: "有效", revoked: "已撤销" } },
      token_hash: { label: "密钥", secret: true },
    },
  },
  ha_connection: {
    label: "Home Assistant 连接",
    fields: { value_json: { label: "连接", json: 1 } },
  },
  location_settings: {
    label: "定位验证设置",
    fields: { value_json: { label: "设置", json: 2 } },
  },
  pricing_plan: {
    label: "计费方案",
    fields: {
      kind: { label: "类型" },
      name: { label: "名称" },
      enabled: { label: "启用", flag: true },
      status: { label: "状态", words: { active: "使用中", archived: "已归档" } },
      provider_json: { label: "价格", json: 1 },
    },
  },
  pricing_effect: {
    label: "计费效果",
    fields: {
      name: { label: "名称" },
      type: { label: "类型" },
      scope: { label: "范围" },
      value: { label: "数值", money: true },
      consumable: { label: "消耗", flag: true },
      limit_per_day: { label: "每日上限" },
      active_at: { label: "生效时间" },
      expires_at: { label: "失效时间" },
      status: { label: "状态", words: { active: "使用中", archived: "已归档" } },
      config_json: { label: "条件", json: 1 },
    },
  },
  asset_definition: {
    label: "资产定义",
    fields: {
      name: { label: "名称" },
      stackable: { label: "可叠加", flag: true },
      status: { label: "状态", words: { active: "使用中", archived: "已归档" } },
      pricing_effect_id: { label: "计费效果", ref: true },
      active_at: { label: "生效时间" },
      expires_at: { label: "失效时间" },
      metadata_json: { label: "附加设置", json: 1 },
    },
  },
  present: {
    label: "礼物",
    fields: {
      name: { label: "名称" },
      once_per_player: { label: "每人限领一次", flag: true },
      active_at: { label: "生效时间" },
      expires_at: { label: "失效时间" },
      status: { label: "状态", words: { active: "使用中", archived: "已归档" } },
      grants_json: { label: "内容", json: 0 },
    },
  },
  redeem_code: {
    label: "兑换码",
    fields: {
      // Whoever has the code can redeem it.
      code: { label: "兑换码", secret: true },
      present_id: { label: "礼物", ref: true },
      active_at: { label: "生效时间" },
      expires_at: { label: "失效时间" },
      max_use_count: { label: "可用次数" },
    },
  },
  gift_offer: {
    label: "充值商品",
    fields: {
      enabled: { label: "上架", flag: true },
      price: { label: "价格", money: true },
      section: { label: "分区" },
      sort_order: { label: "排序" },
    },
  },
  shop: {
    label: "店铺资料",
    fields: {
      name: { label: "名称" },
      latitude: { label: "纬度" },
      longitude: { label: "经度" },
      radius_meters: { label: "允许距离（米）" },
      hero_data: { label: "封面", opaque: true },
    },
  },
  billing_settings: {
    label: "营业设置",
    fields: {
      auto_register: { label: "自动建档", flag: true },
      identity_binding_required: { label: "必须绑定身份", flag: true },
      checkin_geo: { label: "入场定位验证", flag: true },
      checkout_geo: { label: "结账定位验证", flag: true },
      machine_geo: { label: "机台定位验证", flag: true },
      bot_contact: { label: "绑定提示" },
    },
  },
  identity_group: {
    label: "身份组",
    fields: {
      name: { label: "名称" },
      assets_json: { label: "资产", json: 0 },
    },
  },
  shop_setting: {
    label: "设置",
    fields: { value_json: { label: "内容", json: 1 } },
  },
};

/** What the log calls each setting a shop keeps under a key. */
const SETTING_NAMES: Readonly<Record<string, string>> = {
  "store.profile": "店铺档案",
  "venue.operations": "运营",
  "devices.homeassistant_connection": "Home Assistant 地址",
  "devices.ttlock_connection": "通通锁",
  "devices.ha_watcher_limit": "Home Assistant 监听数量",
  "devices.idle_power": "闲置自动关机",
  "player.registration": "新玩家注册",
  "player.privacy": "玩家隐私模式",
  "cashier.settings": "前台收银",
  "reports.settings": "统计",
  "ai.model": "大模型",
  "store.proof_recipients": "收款方信息",
  "store.proof_verification": "付款凭证自动核验",
  "store.recharge_channels": "购买渠道",
  "store.payment_qr_links": "收款码",
};

export const appSettingName = (key: string) => SETTING_NAMES[key] ?? key;

/** What the log calls the keys inside a JSON column; one not named here goes by its own name. */
const KEY_LABELS: Readonly<Record<string, string>> = {
  products: "商品",
  purchaseOptions: "购买方式",
  announceGroups: "播报组",
  replyTemplates: "回复文案",
  replyGroups: "回复群",
  playerCommands: "玩家命令",
  staffCommands: "店员命令",
  doorResourceId: "门锁资源",
  idleReminderMinutes: "闲置提醒分钟数",
  programs: "游戏程序",
  defaultProgram: "默认程序",
  allowedRoots: "允许目录",
  buttons: "按键",
  entityId: "实体",
  connectionId: "连接",
  lockId: "门锁",
  url: "地址",
  token: "控制令牌",
  readToken: "只读令牌",
  ble: "蓝牙信标",
  resources: "资源定位",
  rssiThreshold: "信号阈值",
  timeZone: "时区",
  rules: "时间规则",
  relations: "关联方案",
  priceCap: "封顶",
  includedPricingConfigIds: "计入的方案",
  amount: "金额",
  items: "费用项",
  name: "名称",
  coinCooldownMs: "投币冷却（毫秒）",
  defaultPresentId: "注册赠礼",
  enabled: "开关",
  resourceId: "前台资源",
  stayCapHours: "有效停留上限（小时）",
  endpoint: "接口地址",
  model: "模型",
  apiKey: "接口密钥",
  clientId: "应用编号",
  clientSecret: "应用密钥",
  appAccount: "账号",
  appPwd: "账号密码",
  accessToken: "访问令牌",
  refreshToken: "刷新令牌",
  accessTokenExpiresAt: "令牌到期时间",
  callbackSecret: "回调密钥",
  baseUrl: "接口地址",
  shopEmpty: "全店无人时",
  device: "单台闲置时",
  keepMinutes: "保留分钟数",
  devices: "不自动关机的设备",
  count: "数量",
  wechat: "微信收款方",
  alipay: "支付宝收款方",
};

/** A key holding a credential, wherever in a JSON column it sits. */
const SECRET_KEY = /(token|secret|password|pwd|apikey|hash|channel|binding)$/i;
/** Keys inside a JSON column that say nothing: when it was written, or its own id. */
const SILENT_KEYS: Partial<Record<ConfigEntity, ReadonlySet<string>>> = { ha_connection: new Set(["id", "updatedAt"]), pricing_plan: new Set(["id"]) };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().filter((key) => value[key] !== undefined).map((key) => [key, sorted(value[key])]));
}

/** Whether two values are the same, whatever order their keys were written in. */
const same = (a: unknown, b: unknown) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));

/** A value as the log may keep it: every credential inside it is left out. */
function withoutSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutSecrets);
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !SECRET_KEY.test(key)).map(([key, each]) => [key, withoutSecrets(each)]));
}

const empty = (value: unknown) => value === undefined || value === null || value === ""
  || (Array.isArray(value) && !value.length) || (isObject(value) && !Object.keys(value).length);

function parsed(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

type Sides = { before: unknown; after: unknown };

/** A secret that changed: which sides had one, and nothing of what it was. */
const secretChange = (field: string, { before, after }: Sides): ConfigFieldChange =>
  ({ field, secret: true, ...(empty(before) ? {} : { from: MASKED }), ...(empty(after) ? {} : { to: MASKED }) });

/** A value as a declared rule lets the log keep it: a key with no rule is a secret. */
function ruled(value: unknown, rule: LooseRule | undefined): unknown {
  if (!rule || rule.log === "mask") return empty(value) ? value : MASKED;
  const under = (item: unknown, shape: LooseShape) => (isObject(item)
    ? Object.fromEntries(Object.entries(item).filter(([key]) => shape[key]?.log !== "omit").map(([key, each]) => [key, ruled(each, shape[key])]))
    : MASKED);
  if (rule.each) return Array.isArray(value) ? value.map((item) => under(item, rule.each!)) : MASKED;
  return rule.fields && value !== undefined ? under(value, rule.fields) : value;
}

/** The keys of a JSON column that differ, told by its declared shape. */
function shapedChanges(shape: LooseShape, sides: Sides): ConfigFieldChange[] {
  const before = isObject(sides.before) ? sides.before : {};
  const after = isObject(sides.after) ? sides.after : {};
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((key): ConfigFieldChange[] => {
    const rule = shape[key];
    const raw = { before: before[key], after: after[key] };
    // Compared as stored, so that a masked value changing is still a change.
    if (rule?.log === "omit" || same(raw.before, raw.after) || (empty(raw.before) && empty(raw.after))) return [];
    if (!rule || rule.log === "mask") return [secretChange(key, raw)];
    return [{ field: key, ...told("from", ruled(raw.before, rule)), ...told("to", ruled(raw.after, rule)) }];
  });
}

/** One side of a change as the record keeps it. */
function told(side: "from" | "to", value: unknown): Partial<ConfigFieldChange> {
  if (value === undefined || empty(value)) return {};
  return JSON.stringify(value).length > MAX_KEPT_LENGTH ? { big: true } : { [side]: value };
}

function compare(entity: ConfigEntity, path: string, key: string, sides: Sides, depth: number, secret: boolean): ConfigFieldChange[] {
  const { before, after } = sides;
  if (SILENT_KEYS[entity]?.has(key)) return [];
  const objects = (isObject(before) || before === undefined) && (isObject(after) || after === undefined);
  if (depth > 0 && objects && (isObject(before) || isObject(after))) {
    const keys = [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])];
    return keys.flatMap((each) => compare(entity, path ? `${path}.${each}` : each, each,
      { before: (before as Record<string, unknown> | undefined)?.[each], after: (after as Record<string, unknown> | undefined)?.[each] },
      depth - 1, secret || SECRET_KEY.test(each)));
  }
  if (same(before, after) || (empty(before) && empty(after))) return [];
  if (secret) return [secretChange(path, sides)];
  if (configEntities[entity].fields[key]?.opaque) return [{ field: path, big: true }];
  const kept = (side: "from" | "to", value: unknown) => (empty(value) ? {} : told(side, withoutSecrets(value)));
  return [{ field: path, ...kept("from", before), ...kept("to", after) }];
}

/**
 * The fields that differ between a row before and after a change, secrets without their values. Nothing differing means
 * nothing happened. A JSON column's keys are told apart as `column.key`.
 */
export function configChanges(
  entity: ConfigEntity, before: ConfigRow | null, after: ConfigRow | null,
  /** The row's key, which says what shape its JSON goes by. */
  key?: Readonly<Record<string, string>>,
): ConfigFieldChange[] {
  return Object.entries(configEntities[entity].fields).flatMap(([column, field]) => {
    // A column left out of `after` is not being written.
    if (before && after && !(column in after)) return [];
    const read = (row: ConfigRow | null) => (row === null || row[column] === undefined ? undefined
      : field.json === undefined ? row[column] : parsed(row[column]));
    const sides = { before: read(before), after: read(after) };
    if (field.json === undefined) {
      return compare(entity, column, column, sides, 0, !!field.secret);
    }
    const shape = configShape(entity, key, column);
    const changes = shape ? shapedChanges(shape, sides) : compare(entity, "", column, sides, field.json, !!field.secret);
    return changes.map((change) => ({ ...change, field: change.field ? `${column}.${change.field}` : column }));
  });
}

export function configAction(before: ConfigRow | null, after: ConfigRow | null): ConfigAction {
  return before === null ? "created" : after === null ? "deleted" : "updated";
}

const ACTION_WORDS: Readonly<Record<ConfigAction, string>> = { created: "新增", updated: "修改", deleted: "删除" };

/** A value short and plain enough to read in a log line, else `null`. */
function readable(value: unknown, field: ConfigField | undefined): string | null {
  if (value === undefined || value === null || value === "") return "空";
  if (field?.flag) return value ? "开" : "关";
  if (field?.money && typeof value === "number") return String(value / 100);
  if (typeof value === "string" && field?.words?.[value]) return field.words[value]!;
  if (typeof value === "boolean") return value ? "开" : "关";
  if (typeof value === "number") return String(value);
  return typeof value === "string" && value.length <= 30 ? value : null;
}

/** One changed field as the log says it. */
function said(entity: ConfigEntity, change: ConfigFieldChange, action: ConfigAction): string {
  const [column = "", ...keys] = change.field.split(".");
  const field = configEntities[entity].fields[column];
  const label = keys.length ? KEY_LABELS[keys[0]!] ?? keys[0]! : field?.label ?? column;
  // A secret says whether one was there and is now, never what it was.
  if (change.secret) return change.from === undefined && change.to === undefined ? `${label}改过` : `${label} ${change.from ?? "空"} → ${change.to ?? "空"}`;
  if (action !== "updated" || change.big || field?.ref || keys.at(-1)?.endsWith("Id")) return label;
  const from = readable(change.from, field);
  const to = readable(change.to, field);
  return from === null || to === null ? label : `${label} ${from} → ${to}`;
}

/** What one config change did, as a log line: what was done to which thing, and which of its fields. */
export function describeConfigChange(record: { entity: ConfigEntity; name: string; action: ConfigAction; changes: readonly ConfigFieldChange[] }): {
  template: string;
  params: Record<string, string>;
} {
  const fields = record.action === "updated" ? [...new Set(record.changes.map((change) => said(record.entity, change, record.action)))].join("、") : "";
  return {
    template: fields ? "{action}{entity}「{name}」：{fields}" : "{action}{entity}「{name}」",
    params: {
      action: ACTION_WORDS[record.action],
      entity: configEntities[record.entity]?.label ?? record.entity,
      name: record.name,
      ...(fields ? { fields } : {}),
    },
  };
}

/**
 * What of a shop's setup is changed through events: each entity is a row someone edits. A change is that row before and after;
 * what the event keeps saying of it is which fields differ. A secret is kept as `***`, whatever it was.
 */
import { configRule } from "./config-shapes";
import { keptValue, MASKED, type LooseRule } from "./effects/shape";

export type ConfigEntity = "resource" | "capability" | "resource_group" | "node" | "shop_bot" | "api_token" | "ha_connection" | "location_settings"
  | "pricing_plan" | "pricing_effect" | "asset_definition" | "present" | "redeem_code" | "gift_offer" | "shop" | "billing_settings" | "identity_group" | "member" | "shop_setting";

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
  /** `mask` says only that it changed, and which sides had one. */
  log: "show" | "mask";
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
} & (
  | { json?: never; contents?: never; silent?: never }
  | {
    /** JSON, compared down to this many object keys. `0` compares it whole. */
    json: number;
    /** `public` holds no credential and is kept whole; `declared` goes key by key by its rule (`config-shapes.ts`). */
    contents: "public" | "declared";
    /** Keys inside that say nothing, such as the row's own id. */
    silent?: readonly string[];
  }
);

/** The columns an event tells of. A column not listed is bookkeeping, such as when the row was written. */
export const configEntities: Readonly<Record<ConfigEntity, { label: string; fields: Readonly<Record<string, ConfigField>> }>> = {
  resource: {
    label: "资源",
    fields: {
      name: { label: "名称", log: "show" },
      enabled: { label: "启用", log: "show", flag: true },
      kind: { label: "类型", log: "show" },
      aliases_json: { label: "别名", log: "show", json: 0, contents: "public" },
      resource_group_id: { label: "资源组", log: "show", ref: true },
      pricing_config_override_id: { label: "单独计费方案", log: "show", ref: true },
      capacity: { label: "容量", log: "show" },
      occupancy_minutes: { label: "占用分钟数", log: "show" },
    },
  },
  capability: {
    label: "能力",
    fields: {
      config_json: { label: "设置", log: "show", json: 1, contents: "declared" },
      secret_json: { label: "密钥", log: "mask" },
      credential_hash: { label: "接入凭据", log: "mask" },
    },
  },
  resource_group: {
    label: "资源组",
    fields: {
      name: { label: "名称", log: "show" },
      enabled: { label: "启用", log: "show", flag: true },
      default_pricing_config_id: { label: "默认计费方案", log: "show", ref: true },
    },
  },
  node: {
    label: "硬件节点",
    fields: {
      kind: { label: "类型", log: "show" },
      name: { label: "名称", log: "show" },
      enabled: { label: "启用", log: "show", flag: true },
      channel: { label: "通道", log: "mask" },
      credential_hash: { label: "接入凭据", log: "mask" },
      config_json: { label: "设置", log: "show", json: 1, contents: "declared" },
    },
  },
  shop_bot: {
    label: "机器人",
    fields: {
      name: { label: "名称", log: "show" },
      enabled: { label: "启用", log: "show", flag: true },
      adapter: { label: "接入方式", log: "show" },
      token_id: { label: "接入密钥", log: "show", ref: true },
      config_json: { label: "设置", log: "show", json: 1, contents: "declared" },
      secret_json: { label: "密钥", log: "mask" },
    },
  },
  api_token: {
    label: "接入密钥",
    fields: {
      label: { label: "名称", log: "show" },
      role: { label: "用途", log: "show" },
      status: { label: "状态", log: "show", words: { active: "有效", revoked: "已撤销" } },
      token_hash: { label: "密钥", log: "mask" },
    },
  },
  ha_connection: {
    label: "Home Assistant 连接",
    fields: { value_json: { label: "连接", log: "show", json: 1, contents: "declared" } },
  },
  location_settings: {
    label: "定位验证设置",
    fields: { value_json: { label: "设置", log: "show", json: 2, contents: "declared" } },
  },
  pricing_plan: {
    label: "计费方案",
    fields: {
      kind: { label: "类型", log: "show" },
      name: { label: "名称", log: "show" },
      enabled: { label: "启用", log: "show", flag: true },
      status: { label: "状态", log: "show", words: { active: "使用中", archived: "已归档" } },
      provider_json: { label: "价格", log: "show", json: 1, contents: "public", silent: ["id"] },
    },
  },
  pricing_effect: {
    label: "计费效果",
    fields: {
      name: { label: "名称", log: "show" },
      type: { label: "类型", log: "show" },
      scope: { label: "范围", log: "show" },
      value: { label: "数值", log: "show", money: true },
      consumable: { label: "消耗", log: "show", flag: true },
      limit_per_day: { label: "每日上限", log: "show" },
      active_at: { label: "生效时间", log: "show" },
      expires_at: { label: "失效时间", log: "show" },
      status: { label: "状态", log: "show", words: { active: "使用中", archived: "已归档" } },
      config_json: { label: "条件", log: "show", json: 1, contents: "public" },
    },
  },
  asset_definition: {
    label: "资产定义",
    fields: {
      name: { label: "名称", log: "show" },
      stackable: { label: "可叠加", log: "show", flag: true },
      status: { label: "状态", log: "show", words: { active: "使用中", archived: "已归档" } },
      pricing_effect_id: { label: "计费效果", log: "show", ref: true },
      active_at: { label: "生效时间", log: "show" },
      expires_at: { label: "失效时间", log: "show" },
      metadata_json: { label: "附加设置", log: "show", json: 1, contents: "public" },
    },
  },
  present: {
    label: "礼物",
    fields: {
      name: { label: "名称", log: "show" },
      once_per_player: { label: "每人限领一次", log: "show", flag: true },
      active_at: { label: "生效时间", log: "show" },
      expires_at: { label: "失效时间", log: "show" },
      status: { label: "状态", log: "show", words: { active: "使用中", archived: "已归档" } },
      grants_json: { label: "内容", log: "show", json: 0, contents: "public" },
    },
  },
  redeem_code: {
    label: "兑换码",
    fields: {
      // Whoever has the code can redeem it.
      code: { label: "兑换码", log: "mask" },
      present_id: { label: "礼物", log: "show", ref: true },
      active_at: { label: "生效时间", log: "show" },
      expires_at: { label: "失效时间", log: "show" },
      max_use_count: { label: "可用次数", log: "show" },
    },
  },
  gift_offer: {
    label: "充值商品",
    fields: {
      enabled: { label: "上架", log: "show", flag: true },
      price: { label: "价格", log: "show", money: true },
      section: { label: "分区", log: "show" },
      sort_order: { label: "排序", log: "show" },
    },
  },
  shop: {
    label: "店铺资料",
    fields: {
      name: { label: "名称", log: "show" },
      latitude: { label: "纬度", log: "show" },
      longitude: { label: "经度", log: "show" },
      radius_meters: { label: "允许距离（米）", log: "show" },
      hero_data: { label: "封面", log: "show", opaque: true },
    },
  },
  billing_settings: {
    label: "营业设置",
    fields: {
      auto_register: { label: "自动建档", log: "show", flag: true },
      identity_binding_required: { label: "必须绑定身份", log: "show", flag: true },
      checkin_geo: { label: "入场定位验证", log: "show", flag: true },
      checkout_geo: { label: "结账定位验证", log: "show", flag: true },
      machine_geo: { label: "机台定位验证", log: "show", flag: true },
      bot_contact: { label: "绑定提示", log: "show" },
    },
  },
  identity_group: {
    label: "身份组",
    fields: {
      name: { label: "名称", log: "show" },
      assets_json: { label: "资产", log: "show", json: 0, contents: "public" },
    },
  },
  member: {
    label: "成员",
    fields: {
      // The member is named by what the log calls them; the account is kept for telling two of a name apart.
      user_id: { label: "账号", log: "show", ref: true },
      role: { label: "身份", log: "show", words: { owner: "负责人", staff: "店员" } },
      permissions_json: { label: "权限", log: "show", json: 0, contents: "public" },
    },
  },
  shop_setting: {
    label: "设置",
    fields: { value_json: { label: "内容", log: "show", json: 1, contents: "declared" } },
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
  "player.binding_policy": "必绑平台身份规则",
  "player.display_name_rule": "玩家默认名称规则",
  "cashier.settings": "前台收银",
  "reports.settings": "统计",
  "ai.model": "大模型",
  "store.proof_recipients": "收款方信息",
  "store.proof_verification": "付款凭证自动核验",
  "store.recharge_channels": "购买渠道",
  "store.payment_qr_links": "收款码",
  "bot.chats": "Bot 群聊目录",
};

export const appSettingName = (key: string) => SETTING_NAMES[key] ?? key;

/** What the log calls the keys inside a JSON column; one not named here goes by its own name. */
const KEY_LABELS: Readonly<Record<string, string>> = {
  adapter: "接入方式",
  entryPricing: "入场计费",
  door: "门锁",
  connection: "连接与展示",
  access: "群聊与权限",
  commands: "指令与回复",
  broadcasts: "播报方案",
  chats: "群聊",
  products: "商品",
  purchaseOptions: "购买方式",
  announceGroups: "播报组",
  replyTemplates: "回复文案",
  replyButtons: "回复按钮",
  replyGroups: "回复群",
  chatRules: "群聊规则",
  commandMode: "命令模式",
  disabledCommands: "停用命令",
  announcements: "主动播报",
  playerCommands: "玩家命令",
  staffCommands: "店员命令",
  doorResourceId: "门锁资源",
  idleReminderMinutes: "闲置提醒分钟数",
  commandAliases: "命令别名",
  qqOfficial: "QQ 官方机器人",
  sources: "名称引用来源",
  programs: "游戏程序",
  defaultProgram: "默认程序",
  allowedRoots: "允许目录",
  updateSource: "更新下载源",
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
  manualTimeZone: "手动设置时区",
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
  keywords: "收款方关键词",
  transport: "连接方式",
  keys: "按键",
  nodeId: "硬件节点",
  channel: "通道",
  keyId: "投币按键",
  cap: "投币上限",
  afterSwipe: "自动投币",
  feedbackNodeId: "投币回报节点",
  feedbackPin: "投币回报引脚",
  feedbackEdge: "投币回报触发沿",
  feedbackDebounceMs: "投币回报防抖（毫秒）",
  feedbackSignal: "投币回报信号",
  haWatch: "监听 Home Assistant",
  pricingConfigIds: "对局方案",
  startWhen: "开始对局计费",
  tokenId: "接入密钥",
  readOnlyNotice: "只读提示",
  powerOffStaffOnly: "仅店员可关机",
  doorPasswordOnEntry: "入场发送门锁密码",
  internalUrl: "内网地址",
  readUserId: "只读账号",
  readAccess: "只读权限",
  readError: "读取错误",
  maxTokens: "最大输出 Token",
  contextWindow: "上下文窗口",
  providers: "必绑平台",
  mode: "满足方式",
};

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().filter((key) => value[key] !== undefined).map((key) => [key, sorted(value[key])]));
}

/** Whether two values are the same, whatever order their keys were written in. */
const same = (a: unknown, b: unknown) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));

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

/** One side of a change as the record keeps it. */
function told(side: "from" | "to", value: unknown): Partial<ConfigFieldChange> {
  if (value === undefined || empty(value)) return {};
  return JSON.stringify(value).length > MAX_KEPT_LENGTH ? { big: true } : { [side]: value };
}

const SHOWN: LooseRule = { log: "show" };

/** The rule for one key under a rule: inside what is shown whole, all of it is; with no rule, nothing is. */
const ruleOf = (rule: LooseRule | undefined, key: string): LooseRule | undefined => {
  if (rule?.log !== "show") return undefined;
  return rule.fields ? rule.fields[key] : SHOWN;
};

type Column = { field: ConfigField; silent: ReadonlySet<string> };

/** What differs at `path`, down to `depth` object keys, as `rule` lets the log keep it. */
function compare(column: Column, path: string, sides: Sides, depth: number, rule: LooseRule | undefined): ConfigFieldChange[] {
  const { before, after } = sides;
  if (rule?.log === "omit") return [];
  const objects = (isObject(before) || before === undefined) && (isObject(after) || after === undefined);
  if (depth > 0 && objects && (isObject(before) || isObject(after))) {
    const keys = [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])];
    return keys.filter((each) => !column.silent.has(each)).flatMap((each) => compare(column, path ? `${path}.${each}` : each,
      { before: (before as Record<string, unknown> | undefined)?.[each], after: (after as Record<string, unknown> | undefined)?.[each] },
      depth - 1, ruleOf(rule, each)));
  }
  // Compared as stored, so that a masked value changing is still a change.
  if (same(before, after) || (empty(before) && empty(after))) return [];
  if (!rule || rule.log === "mask") return [secretChange(path, sides)];
  if (column.field.opaque) return [{ field: path, big: true }];
  const side = (name: "from" | "to", value: unknown) => (empty(value) ? {} : told(name, keptValue(value, rule)));
  return [{ field: path, ...side("from", before), ...side("to", after) }];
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
  return Object.entries(configEntities[entity].fields).flatMap(([name, field]) => {
    // A column left out of `after` is not being written.
    if (before && after && !(name in after)) return [];
    const read = (row: ConfigRow | null) => (row === null || row[name] === undefined ? undefined
      : field.json === undefined ? row[name] : parsed(row[name]));
    const rule: LooseRule | undefined = field.log === "mask" ? { log: "mask" }
      : field.contents === "declared" ? configRule(entity, key) : SHOWN;
    const changes = compare({ field, silent: new Set(field.silent) }, "", { before: read(before), after: read(after) }, field.json ?? 0, rule);
    return changes.map((change) => ({ ...change, field: change.field ? `${name}.${change.field}` : name }));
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
  // A setting that is one yes or no has no key of its own to be named by.
  const label = keys.length ? KEY_LABELS[keys[0]!] ?? keys[0]!
    : entity === "shop_setting" && typeof (change.to ?? change.from) === "boolean" ? "开关" : field?.label ?? column;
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

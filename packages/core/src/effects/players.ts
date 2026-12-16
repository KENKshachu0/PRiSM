import type { PlayerStatus } from "../storage-ports";
import { effect, kept } from "./declare";

export const player = effect<"player">()({
  fields: {
    player: {
      log: "show",
      fields: {
        id: { log: "omit", column: "id" },
        // Display names are never stored statically on `players`; resolved dynamically from `player_identities.names_json`.
        displayName: { log: "omit", column: null },
        status: { log: "omit", column: "status" },
        createdAt: { log: "omit", column: "created_at" },
        // Told by the cashier profile, not by a column of the player's.
        paymentMode: { log: "omit", column: null },
      },
    },
  },
  record: () => ({}),
  write: { table: "players", row: "insert", of: "player" },
}).saying({
  label: "新建玩家",
  describe: () => ({ template: "创建玩家档案", params: {} }),
});

const PLAYER_STATUS_TEXT: Record<PlayerStatus, string> = { active: "已启用", disabled: "已停用", banned: "已封禁" };

export const player_update = effect<"player_update">()({
  fields: {
    status: { log: "show", column: "status" },
    reportExcluded: { log: "show", column: "report_excluded" },
    privacyMode: { log: "show", column: "privacy_mode" },
  },
  record: kept,
  write: { table: "players", row: "update", event: { id: "player" }, eventKeys: ["id"] },
}).saying({
  label: "玩家资料",
  describe: (record) => {
    const parts: string[] = [];
    const params: Record<string, string> = {};
    const say = (name: string, label: string, text: string) => {
      parts.push(`${label}：${text}`);
      params[name] = text;
    };
    if (record.status !== undefined) say("status", "状态", PLAYER_STATUS_TEXT[record.status] ?? record.status);
    if (record.reportExcluded !== undefined) say("reportExcluded", "报表", record.reportExcluded ? "排除" : "计入");
    if (record.privacyMode !== undefined) say("privacyMode", "隐私模式", record.privacyMode ? "开启" : "关闭");
    params.changes = parts.join("，") || "更新资料";
    return { template: "{changes}", params };
  },
});

export const player_identity = effect<"player_identity">()({
  fields: {
    action: { log: "show" },
    provider: { log: "show" },
    subject: { log: "show" },
    displayName: { log: "show" },
    namesJson: { log: "omit" },
    createdAt: { log: "omit" },
  },
  record: kept,
  write: { custom: "player_identity", tables: ["player_identities"] },
}).saying({
  label: "外部身份",
  describe: (record): { template: string; params: Record<string, string> } => {
    const params = { provider: record.provider, subject: record.subject, action: record.action === "bind" ? "绑定" : record.action === "unbind" ? "解绑" : "改名" };
    if (record.action === "rename") {
      if (record.displayName) return { template: "{provider}:{subject} 称呼更新为 {name}", params: { ...params, name: record.displayName } };
      return { template: "{provider}:{subject} 更新了身份名称", params };
    }
    // A web account is known by an id nobody reads.
    if (record.provider === "web-account") return { template: record.action === "bind" ? "关联网页账号" : "解除网页账号关联", params };
    return { template: record.action === "bind" ? "绑定 {provider}:{subject}" : "解绑 {provider}:{subject}", params };
  },
});

export const identity_conversion = effect<"identity_conversion">()({
  fields: { sourceProvider: { log: "show" }, targetProvider: { log: "show" } },
  record: kept,
  write: { custom: "identity_conversion", tables: ["player_identities"] },
}).saying({
  label: "身份类型转换",
  describe: (record) => ({ template: "{from} 身份改为 {to}", params: { from: record.sourceProvider, to: record.targetProvider } }),
});

export const binding_code = effect<"binding_code">()({
  // Neither the code nor what it hashes to.
  fields: { userId: { log: "omit", column: "user_id", key: true }, codeHash: { log: "omit", column: "code_hash", key: true } },
  record: kept,
  write: { table: "platform_binding_codes", row: "delete" },
}).saying({
  label: "绑定验证码",
  describe: () => ({ template: "验证码已使用", params: {} }),
});

export const player_card = effect<"player_card">()({
  fields: {
    cardId: { log: "show" },
    cardType: { log: "show" },
    source: { log: "omit" },
    // Never the number, its hash or its encryption.
    cardHash: { log: "omit" },
    cardEncrypted: { log: "omit" },
  },
  record: kept,
  write: { custom: "player_card", tables: ["player_cards"] },
}).saying({
  label: "实体卡",
  describe: (record) => ({
    template: "绑定一张 {card} 卡",
    params: { card: record.cardType, cardId: record.cardId },
  }),
});

export const cashier_card = effect<"cashier_card">()({
  fields: { cardKind: { log: "show", column: "card_kind" }, cardUid: { log: "omit", column: "card_uid" } },
  record: kept,
  write: { table: "cashier_profiles", row: "insert", event: { player_id: "player", created_at: "occurredAt" } },
}).saying({
  label: "前台档案卡",
  describe: (record) => ({ template: "用 {kind} 卡建立前台档案", params: { kind: record.cardKind } }),
});

export const player_delete = effect<"player_delete">()({
  fields: {
    displayName: { log: "show" },
    identityCount: { log: "show" },
  },
  record: kept,
  write: {
    custom: "player_delete",
    tables: [
      "player_identities",
      "player_cards",
      "cashier_profiles",
      "player_sessions",
      "resource_occupancies",
      "payment_proof_uploads",
      "players",
    ],
  },
}).saying({
  label: "删除玩家",
  describe: (record): { template: string; params: Record<string, string> } =>
    record.displayName
      ? { template: "删除玩家档案「{name}」", params: { name: record.displayName } }
      : { template: "删除玩家档案", params: {} },
});

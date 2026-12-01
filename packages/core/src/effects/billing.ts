import type { PricingScheduleStep } from "../shop-event-effects";
import { effect, kept } from "./declare";

/** What the log keeps of a visit: which it is and what plan it bills. */
const session = {
  id: { log: "show" },
  pricingConfigId: { log: "show" },
  playerId: { log: "omit" },
  startedAt: { log: "omit" },
  endedAt: { log: "omit" },
  status: { log: "omit" },
  pricingConfigIds: { log: "omit" },
  pricingReleaseId: { log: "omit" },
  paymentStatus: { log: "omit" },
  label: { log: "omit" },
  metadata: { log: "omit" },
} as const;

const VISIT_CHANGE_TEXT: Record<"closed" | "opened" | "paid", string> = { opened: "开始", closed: "停止", paid: "结清" };

export const visit = effect<"visit">()({
  fields: { close: { log: "show", each: session }, open: { log: "show", each: session }, pay: { log: "show", each: session } },
  /** One record per change. */
  record: ({ close, open, pay }) => ([["closed", close], ["opened", open], ["paid", pay]] as const).flatMap(([change, sessions]) =>
    (sessions ?? []).map((each) => ({ change, sessionId: each.id, planId: each.pricingConfigId ?? null }))),
  write: { custom: "visit", tables: ["sessions"] },
}).saying({
  label: "计费场次",
  refs: { planId: "plan" },
  describe: (record, names) => ({
    template: "{action} {plan}",
    params: {
      action: VISIT_CHANGE_TEXT[record.change],
      plan: (record.planId ? names.planName?.(record.planId) : undefined) ?? record.planId ?? "场次",
      sessionId: record.sessionId,
    },
  }),
});

export const seat = effect<"seat">()({
  fields: {
    seat: {
      log: "show",
      fields: {
        resourceId: { log: "show" },
        sessionId: { log: "omit" },
        entrySessionId: { log: "omit" },
        entryOwned: { log: "omit" },
        joinedAt: { log: "omit" },
      },
    },
    leftResourceId: { log: "show" },
  },
  record: ({ seat, leftResourceId }) => ({ resourceId: seat?.resourceId ?? null, leftResourceId: leftResourceId ?? null }),
  // The table is the platform's (`table_seats`): a shop has one place per player.
  write: { custom: "seat", tables: ["table_seats"] },
}).saying({
  label: "桌位变更",
  refs: { resourceId: "resource", leftResourceId: "resource" },
  describe: (record, names): { template: string; params: Record<string, string> } => {
    const to = record.resourceId ? (names.resourceName?.(record.resourceId) ?? record.resourceId) : null;
    const from = record.leftResourceId ? (names.resourceName?.(record.leftResourceId) ?? record.leftResourceId) : null;
    if (from && to) return { template: "换桌 {from} → {to}", params: { from, to } };
    if (to) return { template: "入座 {to}", params: { to } };
    if (from) return { template: "离座 {from}", params: { from } };
    return { template: "清除座位", params: {} };
  },
});

export const bill = effect<"bill">()({
  fields: {
    // Amounts and lines stay in the bill's own tables.
    checkout: {
      log: "show",
      fields: {
        id: { log: "show" },
        playerId: { log: "omit" },
        subtotal: { log: "omit" },
        total: { log: "omit" },
        status: { log: "omit" },
        settledAt: { log: "omit" },
        externalPayment: { log: "omit" },
        timeline: { log: "omit" },
      },
    },
    settlements: { log: "omit" },
    pricingHistory: { log: "omit" },
    pricingCapHistory: { log: "omit" },
  },
  record: ({ checkout }) => ({ checkoutId: checkout.id }),
  write: {
    custom: "bill",
    tables: ["player_checkouts", "checkout_timelines", "settlements", "settlement_charge_items", "settlement_adjustments",
      "pricing_history_entries", "pricing_cap_history_entries"],
  },
}).saying({
  label: "账单",
  // The checkout's id is the platform's own; nobody reading the log knows a bill by it.
  describe: (record) => ({ template: "生成账单", params: { checkoutId: record.checkoutId } }),
});

const PRICING_SCHEDULE_TEXT: Record<PricingScheduleStep["action"], string> = {
  scheduled: "排定",
  edited: "修改",
  carried: "同步改动到",
  cancelled: "取消",
  applied: "生效",
  failed: "未能生效",
};

export const pricing_schedule = effect<"pricing_schedule">()({
  fields: {
    changeId: { log: "show" },
    name: { log: "show" },
    step: {
      log: "show",
      fields: {
        action: { log: "show" },
        effectiveAt: { log: "omit" },
        target: { log: "omit" },
        source: { log: "omit" },
        restoredFrom: { log: "omit" },
        note: { log: "omit" },
        actorId: { log: "omit" },
        actorName: { log: "omit" },
        bindings: { log: "omit" },
        notes: { log: "omit" },
        created: { log: "omit" },
        code: { log: "omit" },
      },
    },
  },
  record: ({ changeId, name, step }) => ({ changeId, name, action: step.action }),
  write: { custom: "pricing_schedule", tables: ["pricing_changes"] },
}).saying({
  label: "调价计划",
  describe: (record) => ({ template: "{action}「{name}」", params: { action: PRICING_SCHEDULE_TEXT[record.action], name: record.name } }),
});

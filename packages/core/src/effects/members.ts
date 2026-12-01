import type { BillingRole } from "../shop-event-effects";
import { effect, kept } from "./declare";

const BILLING_ROLE_TEXT: Record<BillingRole, string> = { owner: "店主", manager: "账务管理", viewer: "账务查看", none: "无" };

export const staff_access = effect<"staff_access">()({
  fields: {
    userId: { log: "omit" },
    staffId: { log: "show" },
    name: { log: "show" },
    from: { log: "show" },
    to: { log: "show" },
  },
  record: kept,
  write: { custom: "staff_access", tables: ["staff_users", "shop_staff_accounts"] },
}).saying({
  label: "账务权限",
  describe: (record) => ({
    template: "「{name}」的账务权限 {from} → {to}",
    params: { name: record.name, from: BILLING_ROLE_TEXT[record.from], to: BILLING_ROLE_TEXT[record.to] },
  }),
});

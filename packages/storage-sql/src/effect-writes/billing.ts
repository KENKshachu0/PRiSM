import { billStatements } from "../bill-writes";
import { pricingIdentityGroupRefusal } from "../config-writes";
import { pricingScheduleStatements } from "../pricing-writes";
import { visitStatements } from "../visit-writes";
import type { CustomWrites } from "./types";

export const billingWrites: CustomWrites<"visit" | "seat" | "bill" | "pricing_schedule"> = {
  visit: {
    statements: (effect, { shop }) => visitStatements(shop, effect),
    refusals: [
      { when: "PRICING_STATE_REVISION_MISMATCH", code: "PRICING_STATE_REVISION_MISMATCH", message: "计费状态已变化，请重新确认" },
      { when: "PRICING_CONFIG_NOT_IN_RELEASE", code: "PRICING_CONFIG_NOT_IN_RELEASE", message: "当前入场版本不包含此计费方案，请先结账后重新入场" },
      // The unique active-plan index.
      { when: "idx_sessions_active_plan", code: "PRICING_PLAN_ALREADY_ACTIVE", message: "该计费方案已在计费中" },
    ],
  },
  seat: {
    statements: ({ seat }, { shop, playerId }) => [
      { sql: `DELETE FROM table_seats WHERE shop_id = ${shop} AND player_id = ?`, params: [playerId()] },
      ...(seat ? [{
        sql: `INSERT INTO table_seats(shop_id, player_id, machine_id, session_id, entry_session_id, entry_owned, joined_at)
              VALUES (${shop}, ?, ?, ?, ?, ?, ?)`,
        params: [playerId(), seat.resourceId, seat.sessionId, seat.entrySessionId, seat.entryOwned ? 1 : 0, seat.joinedAt],
      }] : []),
    ],
  },
  bill: { statements: (effect, { input }) => billStatements(input, effect) },
  pricing_schedule: {
    statements: (effect, { shop, event }) => pricingScheduleStatements(shop, effect, event.occurredAt),
    refusals: [pricingIdentityGroupRefusal],
  },
};

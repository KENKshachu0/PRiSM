import type { EventEffect, Session } from "@prism/core";
import type { SqlStatement } from "./repositories";

type Visit = Extract<EventEffect, { kind: "visit" }>;

/** Stops, then starts, then marks as paid: a session settled while running is closed first. */
export function visitStatements(shop: string, visit: Visit): SqlStatement[] {
  const closedAt = (session: Session) => {
    if (!session.endedAt) throw new Error(`Session ${session.id} is closed without a time.`);
    return session.endedAt.toISOString();
  };
  return [
    // Only what is still running stops: a session already closed keeps when it ended.
    ...(visit.close ?? []).map((session) => ({
      sql: `UPDATE sessions SET status = 'closed', ended_at = ? WHERE shop_id = ${shop} AND id = ? AND status = 'active'`,
      params: [closedAt(session), session.id],
    })),
    // The unique active-plan index refuses a second session of a plan, so a change planned from stale state fails whole.
    ...(visit.open ?? []).map((session) => ({
      sql: `INSERT INTO sessions (shop_id, id, player_id, started_at, ended_at, status, pricing_config_ids_json, payment_status, label, metadata_json)
            VALUES (${shop}, ?, ?, ?, NULL, 'active', ?, 'unpaid', ?, ?)`,
      params: [
        session.id,
        session.playerId,
        session.startedAt.toISOString(),
        JSON.stringify(session.pricingConfigIds ?? []),
        session.label ?? null,
        session.metadata ? JSON.stringify(session.metadata) : null,
      ],
    })),
    ...(visit.pay ?? []).map((session) => ({
      sql: `UPDATE sessions SET status = 'closed', ended_at = COALESCE(ended_at, ?), payment_status = 'paid' WHERE shop_id = ${shop} AND id = ?`,
      params: [closedAt(session), session.id],
    })),
  ];
}

import { PrismDomainError, type EventEffect, type Session } from "@prism/core";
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

/** Turns the database's session guards into the domain errors callers handle. */
export function sessionWriteError(error: unknown): unknown {
  const message = String(error);
  if (message.includes("PRICING_CONFIG_NOT_IN_RELEASE")) {
    return new PrismDomainError("当前入场版本不包含此计费方案，请先结账后重新入场", "PRICING_CONFIG_NOT_IN_RELEASE");
  }
  if (message.includes("idx_sessions_active_plan")) {
    return new PrismDomainError("该计费方案已在计费中", "PRICING_PLAN_ALREADY_ACTIVE");
  }
  return error;
}

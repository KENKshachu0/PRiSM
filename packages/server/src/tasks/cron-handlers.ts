import type { D1DatabaseLike } from "@prism/adapter-d1";
import type { Env } from "../bindings.js";
import { isDeploymentMaintenance } from "../deployment-gate.js";
import { purgeProofUploadsStatement } from "../resources/payment-proof-uploads.js";
import { purgeRefusedProofsStatement } from "../resources/self-service-gifts.js";
import { logger } from "../log.js";

const log = logger("cron");

export async function purgeExpiredPlatformState(
  env: { DB: D1DatabaseLike },
  now = new Date(),
): Promise<void> {
  const cutoff = now.toISOString();
  const sessionCutoff = new Date(+now - 24 * 3600_000).toISOString();
  const historyCutoff = new Date(+now - 30 * 24 * 3600_000).toISOString();
  const existingPlatformTables = await env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('mcp_grants','mcp_tokens','mcp_refresh_tokens','mcp_authorizations','bot_webhook_dedup')",
  )
    .bind()
    .all<{ name: string }>()
    .then((res) => new Set(res.results.map((row) => row.name)))
    .catch(() => new Set<string>());

  const expiryTargets: Array<[string, string]> = [
    ["machine_tickets", cutoff],
    ["auth_challenges", cutoff],
    ["auth_sessions", sessionCutoff],
    ["platform_binding_codes", cutoff],
    ["operation_locks", cutoff],
  ];
  for (const table of ["mcp_grants", "mcp_tokens", "mcp_refresh_tokens", "bot_webhook_dedup"] as const) {
    if (existingPlatformTables.has(table)) expiryTargets.push([table, cutoff]);
  }

  const statements = expiryTargets.map(([table, before]) =>
    env.DB.prepare(
      `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE expires_at < ? ORDER BY expires_at LIMIT 500)`,
    ).bind(before),
  );
  if (existingPlatformTables.has("mcp_authorizations")) {
    statements.push(
      env.DB.prepare(
        "DELETE FROM mcp_authorizations WHERE rowid IN (SELECT rowid FROM mcp_authorizations WHERE (revoked_at IS NOT NULL AND revoked_at < ?) OR (revoked_at IS NULL AND expires_at < ?) ORDER BY COALESCE(revoked_at, expires_at) LIMIT 500)",
      ).bind(historyCutoff, historyCutoff),
    );
  }
  await env.DB.batch([
    ...statements,
    // How pages fared is only useful while it is recent.
    env.DB.prepare(
      "DELETE FROM page_reports WHERE rowid IN (SELECT rowid FROM page_reports WHERE reported_at < ? ORDER BY reported_at LIMIT 500)",
    ).bind(historyCutoff),
  ]);
  // A statement of its own: it holds large rows, and its failing should cost no other cleanup.
  await purgeProofUploadsStatement(env.DB, now).run()
    .catch((error: unknown) => log.error("removing expired proof uploads failed", { event: "proof_uploads_unpurged", error }));
  await purgeRefusedProofsStatement(env.DB, now).run()
    .catch((error: unknown) => log.error("removing old receipts of refused purchases failed", { event: "refused_proofs_unpurged", error }));
}

export async function handleScheduledCron(
  _event: { scheduledTime?: number; cron?: string },
  env: Env,
): Promise<void> {
  if (await isDeploymentMaintenance(env)) {
    return;
  }
  await purgeExpiredPlatformState(env);
}

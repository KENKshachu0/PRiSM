import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { createD1DatabaseFromSqlite } from "../src/local-server.js";
import { deploymentControl, deploymentGateSchema } from "../src/deployment-gate.js";
import { sha256 } from "../src/crypto.js";
import type { Env } from "../src/bindings.js";

async function fixture(options: { phase?: string; maintenance?: 0 | 1 } = {}) {
  const sqlite = new Database(":memory:");
  sqlite.run(deploymentGateSchema);
  const token = "M".repeat(48);
  const owner = await sha256(token);
  sqlite.query("INSERT INTO prism_deployment_gate VALUES ('global',?,?,0,0,'now')").run(owner, options.maintenance ?? 1);
  const env = {
    DB: createD1DatabaseFromSqlite(sqlite),
    PRISM_DEPLOY_PHASE: options.phase ?? "maintenance",
    PRISM_DEPLOY_GUARD: "1",
    PRISM_DEPLOY_TOKEN_HASH: owner,
    PRISM_DEPLOY_REVISION: "a".repeat(40),
  } as unknown as Env;
  const ask = (body: Record<string, unknown>) => deploymentControl(new Request("https://example.test/__prism_deploy", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  }), env, async () => Response.json({ ok: true }));
  return { sqlite, ask };
}

describe("the migration ledger the deploy script asks for", () => {
  it("is empty on a new database, and names what the schema action recorded", async () => {
    const { sqlite, ask } = await fixture();
    try {
      expect(await (await ask({ action: "applied" }))?.json()).toMatchObject({ ok: true, applied: [], phase: "maintenance" });
      expect((await ask({ action: "schema", name: "0001_a.sql", sql: "CREATE TABLE a(id TEXT);" }))?.status).toBe(200);
      expect(await (await ask({ action: "applied" }))?.json()).toMatchObject({ applied: ["0001_a.sql"] });
    } finally {
      sqlite.close();
    }
  });

  it("is only told inside the maintenance, to the maintenance Worker", async () => {
    for (const options of [{ phase: "verify" }, { maintenance: 0 as const }]) {
      const { sqlite, ask } = await fixture(options);
      try {
        expect((await ask({ action: "applied" }))?.status).toBe(409);
      } finally {
        sqlite.close();
      }
    }
  });
});

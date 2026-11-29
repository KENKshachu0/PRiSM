import { expect, test } from "bun:test";
import { applyMigrations } from "./deploy-migrations";

const files = ["0001_a.sql", "0029_a.sql", "0029_b.sql", "0030_c.sql"];

test("only migrations the ledger does not name are sent, in file order", async () => {
  const sent: string[] = [];
  await applyMigrations(files, {
    applied: async () => ["0029_a.sql", "0001_a.sql", "0000_gone.sql"],
    apply: async (name) => { sent.push(name); },
    log: () => {},
  });
  expect(sent).toEqual(["0029_b.sql", "0030_c.sql"]);
});

test("a failed migration stops the ones after it", async () => {
  const sent: string[] = [];
  await expect(applyMigrations(files, {
    applied: async () => [],
    apply: async (name) => { sent.push(name); if (name === "0029_a.sql") throw new Error("boom"); },
    log: () => {},
  })).rejects.toThrow("boom");
  expect(sent).toEqual(["0001_a.sql", "0029_a.sql"]);
});

test("an answer without a list of names applies nothing", async () => {
  for (const answer of [undefined, null, {}, [1]]) {
    const sent: string[] = [];
    await expect(applyMigrations(files, { applied: async () => answer, apply: async (name) => { sent.push(name); } })).rejects.toThrow("applied migrations");
    expect(sent).toEqual([]);
  }
});

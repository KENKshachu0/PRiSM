import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { migrationNameProblems, migrationStamp, newMigrationName } from "./migration-names";

const folder = resolve(import.meta.dir, "..", "migrations");

describe("migration file names", () => {
  test("every file in migrations/ is a frozen numbered name or a UTC timestamp", () => {
    expect(migrationNameProblems(readdirSync(folder).filter((name) => name.endsWith(".sql")))).toEqual([]);
  });

  test("a new migration is named after the UTC second it is created", () => {
    expect(migrationStamp(new Date("2026-11-30T08:15:04.900Z"))).toBe("20261130081504");
    expect(newMigrationName("Resource shop carts!", new Date("2026-11-30T08:15:04Z"))).toBe("20261130081504_resource_shop_carts.sql");
    expect(() => newMigrationName("  ", new Date())).toThrow();
  });

  test("numbered names stop at 0074", () => {
    expect(migrationNameProblems(["0074_store_payment_qr.sql"])).toEqual([]);
    expect(migrationNameProblems(["0075_resource_shop_carts.sql"])).toHaveLength(1);
  });

  test("timestamps must be real UTC times and unique", () => {
    expect(migrationNameProblems(["20261130081504_a.sql", "20261130081505_b.sql"])).toEqual([]);
    expect(migrationNameProblems(["20261131081504_a.sql"])).toHaveLength(1);
    expect(migrationNameProblems(["20261130081504_a.sql", "20261130081504_b.sql"])).toHaveLength(1);
    expect(migrationNameProblems(["2026113008150_a.sql", "20261130081504_Upper.sql"])).toHaveLength(2);
  });

  test("timestamped files run after every numbered file, in the deploy script's order", () => {
    const names = ["20261130081504_b.sql", "0074_store_payment_qr.sql", "0029_a.sql", "20261129235959_a.sql"];
    // The comparator used by scripts/deploy-platform.ts.
    const sorted = [...names].sort((a, b) => parseInt(a) - parseInt(b) || (a < b ? -1 : a > b ? 1 : 0));
    expect(sorted).toEqual(["0029_a.sql", "0074_store_payment_qr.sql", "20261129235959_a.sql", "20261130081504_b.sql"]);
    // Tests that replay migrations sort by plain string order, which agrees.
    expect([...names].sort()).toEqual(sorted);
  });
});

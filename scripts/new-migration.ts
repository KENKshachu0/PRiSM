/**
 * Creates an empty migration named after the current UTC second:
 *
 *   bun run db:migration:new resource shop carts
 *   → migrations/20261130081500_resource_shop_carts.sql
 *
 * See `scripts/migration-names.ts` for why migrations are no longer numbered.
 */
import { existsSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { newMigrationName } from "./migration-names";

const name = newMigrationName(process.argv.slice(2).join(" "), new Date());
const path = resolve(import.meta.dir, "..", "migrations", name);
if (existsSync(path)) throw new Error(`${name} already exists; wait a second and run again`);
writeFileSync(path, "");
console.log(`migrations/${name}`);

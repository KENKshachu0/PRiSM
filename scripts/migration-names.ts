/**
 * Migration file names. Up to 0074 they were numbered in sequence, which let branches developed
 * side by side take the same number; every later migration is named after the UTC second it was
 * created (`YYYYMMDDHHmmss_name.sql`), so parallel branches no longer collide. D1 records each
 * applied file by its full name, so the numbered files keep their names for good.
 *
 * Both kinds sort by their leading number (as `scripts/deploy-platform.ts` and Wrangler do), and a
 * timestamp is always larger than any numbered prefix, so the order of applied files never changes.
 */

/** The last migration named with a sequence number. Never raise it. */
export const LAST_NUMBERED_MIGRATION = 74;

const NUMBERED = /^(\d{4})_[a-z0-9_-]+\.sql$/;
const STAMPED = /^(\d{14})_[a-z0-9_-]+\.sql$/;

/** `YYYYMMDDHHmmss` for a UTC moment. */
export function migrationStamp(at: Date): string {
  return at.toISOString().replace(/[-:T]/g, "").slice(0, 14);
}

/** The file name for a new migration created at `at`. */
export function newMigrationName(description: string, at: Date): string {
  const slug = description.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  if (!slug) throw new Error("Describe the migration in a few words, e.g. `bun run db:migration:new resource shop carts`");
  return `${migrationStamp(at)}_${slug}.sql`;
}

function isRealStamp(stamp: string): boolean {
  const at = new Date(`${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(8, 10)}:${stamp.slice(10, 12)}:${stamp.slice(12, 14)}Z`);
  return !Number.isNaN(at.getTime()) && migrationStamp(at) === stamp;
}

/** What is wrong with a migrations folder's file names; empty when nothing is. */
export function migrationNameProblems(names: readonly string[]): string[] {
  const problems: string[] = [];
  const stamps = new Map<string, string>();
  for (const name of names) {
    const numbered = NUMBERED.exec(name);
    const stamped = STAMPED.exec(name);
    if (numbered) {
      if (Number(numbered[1]) > LAST_NUMBERED_MIGRATION) {
        problems.push(`${name}: new migrations are named after the UTC time they were created; run \`bun run db:migration:new <description>\``);
      }
    } else if (stamped) {
      const stamp = stamped[1]!;
      if (!isRealStamp(stamp)) problems.push(`${name}: ${stamp} is not a UTC time (YYYYMMDDHHmmss)`);
      const other = stamps.get(stamp);
      if (other) problems.push(`${name}: shares its timestamp with ${other}; give one of them a later second`);
      stamps.set(stamp, name);
    } else {
      problems.push(`${name}: expected YYYYMMDDHHmmss_description.sql (lower case, digits, _ or -)`);
    }
  }
  return problems;
}

/**
 * Send the live database only the migrations its ledger does not name. Asking
 * once keeps the maintenance short however long the history grows; the Worker
 * still checks the ledger again for each file it is given.
 */
export async function applyMigrations(
  files: readonly string[],
  deps: {
    /** The names in `d1_migrations`. */
    applied(): Promise<unknown>;
    apply(name: string): Promise<void>;
    log?: (line: string) => void;
  },
): Promise<void> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const applied = await deps.applied();
  if (!Array.isArray(applied) || !applied.every((name) => typeof name === "string")) {
    throw new Error("The maintenance Worker did not list the applied migrations");
  }
  const done = new Set<string>(applied);
  const pending = files.filter((name) => !done.has(name));
  log(`Migrations: ${files.length - pending.length} already applied, ${pending.length} pending.`);
  for (const name of pending) {
    await deps.apply(name);
    log(`Migration applied: ${name}`);
  }
}

import type { EventEffect, ShopEventStore } from "@prism/core";
import { actingStaff } from "./event-actor";

/** Whether saving `after` over `before` would change nothing but when it was written. Left out and `null` read the same. */
export function unchanged(before: object, after: object, bookkeeping: readonly string[] = []): boolean {
  const told = (value: object) => JSON.stringify(
    Object.fromEntries(Object.entries(value).filter(([key]) => !bookkeeping.includes(key))),
    (_key, item) => (item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).filter(([, value]) => value !== null).sort(([a], [b]) => a.localeCompare(b)))
      : item),
  );
  return told(before) === told(after);
}

/** Commits one edit of the shop's setup, as the staff member who made it. */
export async function commitSetupEdit(
  dependencies: { events: ShopEventStore; now?: () => Date },
  input: { name: string; title: string; staffId?: string | null | undefined },
  effect: EventEffect,
): Promise<void> {
  await dependencies.events.commit({
    id: crypto.randomUUID(),
    name: input.name,
    // Not a device's own capability, and nobody it happened to.
    capability: "config",
    playerId: null,
    ...actingStaff(input),
    payload: { name: input.title },
    occurredAt: (dependencies.now ?? (() => new Date()))(),
  }, [effect]);
}

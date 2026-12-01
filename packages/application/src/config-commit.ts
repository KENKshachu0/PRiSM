import { appSettingName, configChanges, type EventEffect, type ShopEventStore, type SystemRepository } from "@prism/core";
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

/** The effects writing each of these settings, leaving out those already reading that way. */
export async function appSettingEffects(
  system: Pick<SystemRepository, "getAppSetting">,
  settings: readonly { key: string; value: unknown }[],
): Promise<EventEffect[]> {
  const effects = await Promise.all(settings.map(async ({ key, value }): Promise<EventEffect | null> => {
    const stored = await system.getAppSetting(key) ?? undefined;
    const row = (each: unknown) => ({ value_json: JSON.stringify(each) });
    return configChanges("shop_setting", stored === undefined ? null : row(stored), row(value)).length
      ? { kind: "app_setting", key, ...(stored === undefined ? {} : { before: stored }), after: value }
      : null;
  }));
  return effects.filter((effect): effect is EventEffect => !!effect);
}

/** What the log calls the settings an edit wrote. */
export const appSettingTitle = (effects: readonly EventEffect[]) =>
  effects.map((effect) => (effect.kind === "app_setting" ? appSettingName(effect.key) : "")).filter(Boolean).join("、");

/** Commits one edit of the shop's setup, as the staff member who made it. */
export async function commitSetupEdit(
  dependencies: { events: ShopEventStore; now?: () => Date },
  input: { name: string; title: string; staffId?: string | null | undefined },
  ...effects: EventEffect[]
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
  }, effects);
}

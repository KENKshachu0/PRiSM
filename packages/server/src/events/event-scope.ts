/**
 * Where an event being committed meets the request that caused it. A shop's
 * services write through the stores below: each event is stamped with where the
 * call came from and who made it, and collected so that whoever opened the
 * scope can tell the listeners once the call is over (`withEventsHeard` in
 * `shop-facts.ts`). Nothing that commits an event has to announce it.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { DeviceEvent, DeviceEventVia, ShopEvent } from "@prism/core";
import type { SqlRepositories, SqlShopEventStore } from "@prism/storage-sql";

export type EventScope = {
  via: DeviceEventVia;
  staffId: string | null;
  /** What has been written in this scope, in order, waiting to be heard. */
  committed: DeviceEvent[];
};

export const eventScope = new AsyncLocalStorage<EventScope>();

function stamped(event: ShopEvent): ShopEvent {
  const scope = eventScope.getStore();
  return scope ? { ...event, via: event.via ?? scope.via, staffId: event.staffId ?? scope.staffId } : event;
}

function collect(event: DeviceEvent): DeviceEvent {
  eventScope.getStore()?.committed.push(event);
  return event;
}

export const journaled = (store: SqlShopEventStore): SqlShopEventStore => ({
  commit: async (event, effects, alongside) => collect(await store.commit(stamped(event), effects, alongside)),
});

/** A shop's repositories with every way of committing an event going through the scope. */
export const journaledRepositories = <Repositories extends SqlRepositories>(repositories: Repositories): Repositories => ({
  ...repositories,
  events: journaled(repositories.events),
  commitCheckout: async (checkout) => collect(await repositories.commitCheckout({ ...checkout, event: stamped(checkout.event) })),
});

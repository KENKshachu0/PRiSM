/**
 * The only place a shop's repositories are made. Committing an event is one
 * call, `events.commit(event, effects)`: it writes the event with its effects,
 * stamps where the caller stands (`event-origin.ts`), and tells the shop's
 * subscribers. There is no way to get a store that does less, except the one
 * the dispatcher itself writes with.
 */
import { createD1Repositories, type D1DatabaseLike } from "@prism/adapter-d1";
import type { ShopEvent } from "@prism/core";
import type { SqlRepositories, SqlShopEventStore } from "@prism/storage-sql";
import type { Env } from "../bindings.js";
import { currentOrigin } from "./event-origin.js";
import { tellShopEvents } from "./shop-facts.js";

type ReadInput = { db: D1DatabaseLike; shopId: string; now?: () => Date; id?: () => string };

const create = ({ db, shopId, now, id }: ReadInput) =>
  createD1Repositories({ db, shopId, now: now ?? (() => new Date()), id: id ?? (() => crypto.randomUUID()) });

const stamped = (event: ShopEvent): ShopEvent => ({ ...event, via: event.via ?? currentOrigin().via });

export function shopRepositories(input: ReadInput & { env: Env }): SqlRepositories {
  const repositories = create(input);
  const tell = (events: Parameters<typeof tellShopEvents>[2]) => {
    const origin = currentOrigin();
    // Subscribers read the database itself, not a view of it scoped to the caller's own reads.
    return tellShopEvents({ db: input.env.DB ?? input.db, env: input.env, shopId: input.shopId, ...(origin.hub ? { hub: origin.hub } : {}) }, origin, events);
  };
  const events: SqlShopEventStore = {
    async commit(event, effects) {
      const row = await repositories.events.commit(stamped(event), effects);
      await tell([row]);
      return row;
    },
    async commitAll(commits) {
      const rows = await repositories.events.commitAll(commits.map(({ event, effects }) => ({ event: stamped(event), effects })));
      if (rows.length) await tell(rows);
      return rows;
    },
  };
  return { ...repositories, events };
}

/** For what only reads, or only takes a lock: there is nothing here to commit with. */
export function shopReads(input: ReadInput): Omit<SqlRepositories, "events"> {
  const { events: _events, ...reads } = create(input);
  return reads;
}

/**
 * For a subscriber writing what it concluded while events are being told: it
 * hands the row on to the same telling itself (`emit`), so it is heard there,
 * in order, and not a second time on its own.
 */
export const eventStoreForSubscriber = (input: ReadInput): SqlShopEventStore => create(input).events;

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { relative, resolve } from "node:path";
import type { DeviceEvent } from "@prism/core";
import { splitD1MigrationStatements } from "@prism/storage-sql";
import type { Env, TenantShop } from "../src/bindings.js";
import { fromOrigin } from "../src/events/event-origin.js";
import { eventSubscribers } from "../src/events/subscribers.js";
import { createD1DatabaseFromSqlite } from "../src/local-server.js";
import { createShopDependencies } from "../src/middleware/tenant.js";

test("committing is one call: it writes, stamps where the caller stands, and tells whoever listens", async () => {
  const sqlite = new Database(":memory:");
  const dir = resolve(import.meta.dir, "../../../migrations");
  for (const file of readdirSync(dir).filter((name) => name.endsWith(".sql")).sort())
    for (const sql of splitD1MigrationStatements(readFileSync(resolve(dir, file), "utf8"))) sqlite.run(sql);
  sqlite.run("PRAGMA foreign_keys=OFF");
  const db = createD1DatabaseFromSqlite(sqlite);
  const env = { DB: db } as unknown as Env;
  const shop = { id: "shop", public_id: "shop-code", name: "A", time_zone: "UTC" } as TenantShop;
  const told: Array<Array<Pick<DeviceEvent, "id" | "via">>> = [];
  const subscribers = eventSubscribers as unknown as Array<(typeof eventSubscribers)[number]>;
  subscribers.push({ name: "test-listener", when: "after", wants: ["player.changed"], async run(_context, events) {
    told.push(events.map(({ event }) => ({ id: event.id, via: event.via })));
  } });
  try {
    const { events } = createShopDependencies({ db, shop, env }).repositories;
    const change = (id: string) => ({ id, name: "player.changed", playerId: "p", occurredAt: new Date(), payload: {} });
    // Told by the time `commit` answers, from nowhere when no way in has said.
    await events.commit(change("alone"), []);
    expect(told).toEqual([[{ id: "alone", via: null }]]);
    // The same one call, wherever it is made from.
    const bot = { channel: "bot" as const, resourceId: "b" };
    await fromOrigin({ via: bot }, () => events.commit(change("from-bot"), []));
    // What is committed together is told together.
    await fromOrigin({ via: bot }, () => events.commitAll!([{ event: change("together-1"), effects: [] }, { event: change("together-2"), effects: [] }]));
    expect(told.slice(1)).toEqual([[{ id: "from-bot", via: bot }], [{ id: "together-1", via: bot }, { id: "together-2", via: bot }]]);
    // What fails to commit is told to nobody.
    await expect(events.commit(change("alone"), [])).rejects.toThrow();
    expect(told).toHaveLength(3);
  } finally {
    subscribers.pop();
    sqlite.close();
  }
});

test("only `events/shop-repositories.ts` makes a shop's repositories, so no store can commit unheard", () => {
  const src = resolve(import.meta.dir, "../src");
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => (entry.isDirectory() ? files(resolve(dir, entry.name)) : entry.name.endsWith(".ts") ? [resolve(dir, entry.name)] : []));
  const makers = files(src)
    .filter((file) => /\b(createD1Repositories|createSqlRepositories|createShopEventStore)\b/.test(readFileSync(file, "utf8")))
    .map((file) => relative(src, file).replaceAll("\\", "/"));
  expect(makers).toEqual(["events/shop-repositories.ts"]);
  // The store that tells nobody is the dispatcher's own subscribers' to use, and nothing else's.
  const unheard = files(src)
    .filter((file) => readFileSync(file, "utf8").includes("eventStoreForSubscriber"))
    .map((file) => relative(src, file).replaceAll("\\", "/"))
    .sort();
  expect(unheard).toEqual(["events/shop-repositories.ts", "events/subscribers.ts"]);
});

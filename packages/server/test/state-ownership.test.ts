import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { relative, resolve } from "node:path";
import { effectDeclarations } from "@prism/core";

/**
 * Every change of what a shop keeps is the effect of an event. A table listed
 * here is written by the event writers alone; the list only grows, as more of
 * what the platform keeps comes to be written that way. Anything else writing
 * one needs a reason here for why it is not something that happened.
 *
 * Restoring a backup writes whole tables by their names, which this does not
 * see: it puts back what events had written.
 */
const WRITERS = "storage-sql/src/";
/** Where effects declare themselves: a row one inserts is written from there. */
const DECLARATIONS = "core/src/effects/";
const OWNED: Record<string, { writers: string[]; except?: Record<string, string> }> = {
  asset_holdings: { writers: [`${WRITERS}asset-holding-statements.ts`] },
  present_claims: { writers: [DECLARATIONS] },
  players: { writers: [DECLARATIONS, `${WRITERS}effect-writes/players.ts`] },
  player_identities: {
    writers: [`${WRITERS}effect-writes/players.ts`],
    except: {
      "server/src/local-server.ts": "brings an older local database's rows up to the current shape",
      "server/src/routes/shops/data/shop-data-accounts.ts": "restoring a backup links the accounts it names",
      "server/src/routes/platform/admin-management.ts": "deleting a platform account unlinks it in every shop with it, all or nothing",
    },
  },
  player_cards: {
    writers: [`${WRITERS}effect-writes/players.ts`],
    except: {
      "server/src/resources/cards.ts": "when a card was last used is read off its swipes; revoking an account card takes it from every shop with it, all or nothing",
    },
  },
  cashier_profiles: { writers: [DECLARATIONS, `${WRITERS}effect-writes/players.ts`] },
  resource_occupancies: {
    writers: [`${WRITERS}effect-writes/resources.ts`, `${WRITERS}effect-writes/players.ts`],
    except: {
      "server/src/resources/occupancy/service.ts": "keeping a stay alive is read off the signals that see the player",
      "server/src/local-server.ts": "brings an older local database's rows up to the current shape",
    },
  },
  resource_shop_receipts: { writers: [DECLARATIONS, `${WRITERS}config-writes.ts`] },
  machines: {
    writers: [`${WRITERS}config-writes.ts`],
    except: {
      "server/src/local-server.ts": "brings an older local database's rows up to the current shape",
      "server/src/resources/billed-sql.ts": "restoring a backup of a shop that did not bill",
      "server/src/routes/platform/shops.ts": "creating a shop lays down what it starts with, which is not an event yet; deleting a shop takes its rows with it",
      "server/src/routes/shops/data/shop-data-jobs.ts": "restoring a backup",
    },
  },
  device_capabilities: {
    writers: [`${WRITERS}config-writes.ts`],
    except: {
      "server/src/local-server.ts": "brings an older local database's rows up to the current shape",
      "server/src/resources/capabilities/ha-connections.ts": "brings bindings kept in an older shape onto shop connections",
      "server/src/routes/shops/data/shop-data-jobs.ts": "restoring a backup",
    },
  },
  shop_bots: {
    writers: [`${WRITERS}config-writes.ts`],
    except: {
      "server/src/local-server.ts": "brings an older local database's rows up to the current shape",
      "server/src/routes/platform/shops.ts": "creating a shop lays down its default bot, which is not an event yet; deleting a shop takes its rows with it",
    },
  },
  resource_groups: {
    writers: [`${WRITERS}config-writes.ts`],
    except: {
      "server/src/local-server.ts": "gives a new local database its default group",
      "server/src/resources/billed-sql.ts": "restoring a backup of a shop that did not bill",
      "server/src/resources/repository.ts": "the default group every shop starts with, laid down when it is created or restored",
      "server/src/routes/platform/shops.ts": "creating a shop lays down what it starts with, which is not an event yet; deleting a shop takes its rows with it",
    },
  },
  pricing_configs: {
    writers: [`${WRITERS}config-writes.ts`],
    except: {
      "storage-sql/src/utc-pricing-migration.ts": "moves stored clocks to UTC",
      "server/src/local-server.ts": "gives a new local database its first plan",
      "server/src/routes/platform/shops.ts": "creating a shop lays down what it starts with, which is not an event yet; deleting a shop takes its rows with it",
    },
  },
  pricing_effects: { writers: [`${WRITERS}config-writes.ts`] },
  asset_definitions: {
    writers: [`${WRITERS}config-writes.ts`],
    except: {
      "server/src/local-server.ts": "gives a new local database its currencies",
      "server/src/routes/platform/shops.ts": "creating a shop lays down what it starts with, which is not an event yet, as does setting up billing for it; deleting a shop takes its rows with it",
    },
  },
  presents: { writers: [`${WRITERS}config-writes.ts`] },
  redeem_codes: { writers: [`${WRITERS}config-writes.ts`, `${WRITERS}catalog-writes.ts`] },
  self_service_gift_offers: { writers: [`${WRITERS}config-writes.ts`] },
  app_settings: {
    writers: [`${WRITERS}config-writes.ts`],
    except: {
      "storage-sql/src/utc-pricing-migration.ts": "moves stored clocks to UTC",
      "server/src/local-server.ts": "gives a new local database its settings",
      "server/src/resources/capabilities/ha-connections.ts": "records how setting up a connection's read-only account went, and brings bindings kept in an older shape onto connections",
      "server/src/resources/capabilities/ttlock-service.ts": "keeps the access token the lock provider renews",
      "server/src/routes/platform/shops.ts": "creating a shop lays down what it starts with, which is not an event yet; deleting a shop takes its rows with it",
      "server/src/routes/shops/data/shop-data-jobs.ts": "restoring a backup",
      "server/src/routes/shops/data/shop-data-replace.ts": "restoring a backup",
    },
  },
  shop_billing_settings: {
    writers: [`${WRITERS}config-writes.ts`],
    except: {
      "server/src/local-server.ts": "gives a new local database its settings",
      "server/src/routes/platform/shops.ts": "creating a shop lays down what it starts with, which is not an event yet; deleting a shop takes its rows with it",
      "server/src/routes/shops/data/shop-data-jobs.ts": "restoring a backup",
    },
  },
  shops: {
    writers: [`${WRITERS}config-writes.ts`],
    except: {
      "server/src/local-server.ts": "creates a new local database's shop",
      "server/src/routes/platform/shops.ts": "creating and deleting a shop",
      "server/src/routes/platform/admin-management.ts": "deleting a platform account hands its shops to someone else",
      "server/src/routes/shops/data/shop-data-jobs.ts": "restoring a backup",
    },
  },
  identity_groups: {
    writers: [`${WRITERS}config-writes.ts`],
    except: { "server/src/routes/platform/shops.ts": "deleting a shop takes its rows with it" },
  },
  pricing_changes: {
    writers: [`${WRITERS}pricing-writes.ts`],
    except: {
      "storage-sql/src/pricing-change-schema.ts": "the schema writes down the price list a database already has",
      "server/src/pricing-changes.ts": "the list of applied prices is read off the plans and bindings after each edit",
      "server/src/routes/platform/shops.ts": "deleting a shop removes pending schedules before their identity groups",
      "server/src/routes/shops/data/shop-data-jobs.ts": "restoring a backup",
    },
  },
  shop_nodes: {
    writers: [`${WRITERS}config-writes.ts`],
    except: { "server/src/routes/platform/shops.ts": "deleting a shop takes its rows with it" },
  },
  platform_binding_codes: {
    writers: [DECLARATIONS],
    except: {
      "server/src/routes/shops/index.ts": "a code being made for a player to send; it binds nothing yet",
      "server/src/routes/platform/shops.ts": "deleting a shop takes its rows with it",
      "server/src/routes/platform/admin-management.ts": "deleting a platform account takes its codes with it",
    },
  },
  verified_payment_receipts: { writers: [DECLARATIONS] },
  shop_members: {
    writers: [`${WRITERS}config-writes.ts`],
    except: {
      "server/src/local-server.ts": "gives a new local database its owner",
      "server/src/routes/platform/admin-management.ts": "deleting a platform account hands its shops over, in one transaction across shops",
      "server/src/routes/platform/shops.ts": "creating a shop lays down what it starts with, which is not an event yet; deleting a shop takes its rows with it",
      "server/src/routes/shops/data/shop-data-replace.ts": "restoring a backup",
      "server/src/routes/shops/data/shop-data-accounts.ts": "restoring a backup links the accounts it names",
    },
  },
  staff_users: {
    writers: [`${WRITERS}effect-writes/members.ts`],
    except: {
      "storage-sql/src/repositories.ts": "installing a shop adds its first staff member, as part of what it starts with",
      "server/src/middleware/auth.ts": "an owner acting for the first time gets the row their events are recorded under; nobody changed anything",
      "server/src/local-server.ts": "gives a new local database its owner",
      "server/src/routes/shops/data/shop-data-replace.ts": "restoring a backup",
    },
  },
  shop_staff_accounts: {
    writers: [`${WRITERS}effect-writes/members.ts`],
    except: {
      "server/src/middleware/auth.ts": "an owner acting for the first time gets the row their events are recorded under; nobody changed anything",
      "server/src/local-server.ts": "gives a new local database its owner",
      "server/src/routes/platform/admin-management.ts": "deleting a platform account removes it from every shop in one transaction",
      "server/src/routes/platform/shops.ts": "deleting a shop takes its rows with it",
      "server/src/routes/shops/data/shop-data-replace.ts": "restoring a backup",
      "server/src/routes/shops/data/shop-data-accounts.ts": "restoring a backup links the accounts it names",
    },
  },
  api_tokens: {
    writers: [`${WRITERS}config-writes.ts`],
    except: {
      "storage-sql/src/repositories.ts": "installing a shop issues its first credential, as part of what it starts with",
      "server/src/routes/platform/shops.ts": "creating a shop lays down what it starts with, which is not an event yet; deleting a shop takes its rows with it",
      "server/src/durable-objects/shop-hub.ts": "when a credential was first used, read off its connection",
      "server/src/routes/shops/integration.ts": "when a credential was first used, read off its requests",
    },
  },
  table_seats: { writers: [`${WRITERS}effect-writes/billing.ts`] },
  sessions: {
    writers: [`${WRITERS}visit-writes.ts`],
    except: { "server/src/local-server.ts": "brings an older local database's rows up to the current shape" },
  },
  player_checkouts: {
    writers: [`${WRITERS}bill-writes.ts`],
    except: {
      "server/src/local-server.ts": "brings an older local database's rows up to the current shape",
      "server/src/routes/shops/data/shop-data-jobs.ts": "restoring a backup from before cashier payments moved onto the checkout",
    },
  },
  checkout_timelines: { writers: [`${WRITERS}bill-writes.ts`] },
  settlements: { writers: [`${WRITERS}bill-writes.ts`] },
  settlement_charge_items: { writers: [`${WRITERS}bill-writes.ts`] },
  settlement_adjustments: { writers: [`${WRITERS}bill-writes.ts`] },
  pricing_history_entries: { writers: [`${WRITERS}bill-writes.ts`] },
  pricing_cap_history_entries: { writers: [`${WRITERS}bill-writes.ts`] },
  self_service_gift_order_proofs: {
    writers: [`${WRITERS}proof-writes.ts`],
    except: { "server/src/resources/self-service-gifts.ts": "drops refused purchases' screenshots once they are past keeping" },
  },
  resource_shop_stock: { writers: [`${WRITERS}effect-writes/resources.ts`, `${WRITERS}config-writes.ts`] },
};

const packages = resolve(import.meta.dir, "../..");
const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
  .flatMap((entry) => (entry.isDirectory() ? files(resolve(dir, entry.name)) : entry.name.endsWith(".ts") ? [resolve(dir, entry.name)] : []));
const sources = ["core", "application", "storage-sql", "adapter-d1", "adapter-sqlite", "server"]
  .flatMap((name) => files(resolve(packages, name, "src")))
  .map((file) => ({ path: relative(packages, file).replaceAll("\\", "/"), text: readFileSync(file, "utf8") }));

/**
 * Whether this source writes the table: an `INSERT INTO`, `UPDATE … SET` or `DELETE FROM` naming it. The config writer
 * builds its statements instead, for the table each kind of config is declared to be kept in.
 */
const writes = ({ path, text }: { path: string; text: string }, table: string) =>
  new RegExp(`(INSERT(\\s+OR\\s+\\w+)?\\s+INTO|DELETE\\s+FROM)\\s+${table}\\b|UPDATE\\s+${table}\\s+(AS\\s+\\w+\\s+)?SET\\b`, "i").test(text)
  || (path === `${WRITERS}config-writes.ts` && new RegExp(`\\btable: "${table}"`).test(text))
  || (path.startsWith(DECLARATIONS) && new RegExp(`\\{ table: "${table}", row: "`).test(text));

/** A writer listed as a directory is any file in it. */
const covers = (writer: string, path: string) => (writer.endsWith("/") ? path.startsWith(writer) : writer === path);

test("what events own is written by their writers alone", () => {
  const strays = Object.entries(OWNED).flatMap(([table, { writers, except }]) => sources
    .filter((source) => writes(source, table) && !writers.some((writer) => covers(writer, source.path)) && !except?.[source.path])
    .map(({ path }) => `${table}: ${path}`));
  expect(strays).toEqual([]);
});

test("every writer and exception listed still writes its table", () => {
  const stale = Object.entries(OWNED).flatMap(([table, { writers, except }]) => [...writers, ...Object.keys(except ?? {})]
    .filter((path) => !sources.some((source) => covers(path, source.path) && writes(source, table)))
    .map((path) => `${table}: ${path}`));
  expect(stale).toEqual([]);
});

/** What carries effects out and shows them. It goes by what each declares, never by which one it is. */
const FRAMEWORK = [
  "storage-sql/src/shop-event-store.ts", "storage-sql/src/declared-writes.ts",
  "server/src/events/effect-context.ts", "server/src/events/operation-history.ts",
];

test("nothing carrying effects out knows one by name", () => {
  const kinds = Object.keys(effectDeclarations).join("|");
  // A kind compared with, listed, or keyed on.
  const byName = new RegExp(`\\bkind\\s*[!=]==?\\s*"(${kinds})"|\\bkind: "(${kinds})"|new Set[^\\n]*"(${kinds})"|\\[\\s*"(${kinds})",`);
  const found = FRAMEWORK.flatMap((path) => {
    const source = sources.find((each) => each.path === path);
    if (!source) return [`${path} is gone`];
    return source.text.split("\n").filter((line) => byName.test(line)).map((line) => `${path}: ${line.trim()}`);
  });
  expect(found).toEqual([]);
});

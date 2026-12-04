/**
 * Where whoever is calling the shop's services stands. It is said once at each
 * way in (an HTTP request in `app.ts`, a bot's command in the shop hub), and
 * every event committed on the way takes it from here. Nothing that commits an
 * event says it again, or has anything else to do for the event to be heard
 * (`shop-repositories.ts`).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { DeviceEventVia } from "@prism/core";
import type { HubCalls } from "../durable-objects/shop-hub-client.js";

export type FactOrigin = {
  /** `null` for a caller that stands nowhere in particular, such as a scheduled run. */
  via: DeviceEventVia | null;
  /** A request's `waitUntil`: what only reacts to a fact runs after the answer. */
  defer?: (work: Promise<unknown>) => void;
  /** The client that asked, which already shows what it did and is not pushed its own news. */
  clientId?: string | null;
  /** Destination where the initiating bot answered this command, so broadcasts skip only that chat. */
  botChannel?: string | null;
  /** Human-readable group name (or "私聊") where the initiating bot command was run. */
  botChannelName?: string | null;
  /** The shop hub itself, when it is the one calling: it must not call itself from outside. */
  hub?: HubCalls;
};

const origins = new AsyncLocalStorage<FactOrigin>();

/** Runs work as coming from `origin`. */
export const fromOrigin = <Result>(origin: FactOrigin, work: () => Result): Result => origins.run(origin, work);

export const currentOrigin = (): FactOrigin => origins.getStore() ?? { via: null };

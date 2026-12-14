import { shopBlocks } from "./page-blocks/shop.js";
import type { ShopOrder } from "./shop-cart.js";
import type { ShopConfig } from "./capabilities/catalog.js";
import type { ClimateState, Page, PageBlock, PageCode } from "@prism/page-protocol";
import { clientNotices, type Locale } from "../notices.js";
import { accountMenuFor, bindingBlock, disabledBlock, signInBlock } from "./page-blocks/account.js";
import { cardsBlock } from "./page-blocks/cards.js";
import { climateBlock } from "./page-blocks/climate.js";
import { coinButton, doorButton, nothingHere, powerOffBlocks, tableBlocks } from "./page-blocks/controls.js";
import { entryBlocks } from "./page-blocks/entry.js";
import { gamePicker, takesCardAndCoin, typingBlocks } from "./page-blocks/games.js";
import type { GameState } from "./games.js";
import { translator } from "./page-text.js";
import { pageUi } from "./page-ui.js";

/**
 * The page a player sees after scanning a resource, whole. This is the only
 * place that decides what it shows: clients draw these blocks and hold nothing
 * back, so an everyday change here needs no App Clip release. What a block is
 * made of is in `@prism/page-protocol`; how each business block is filled in is
 * in `page-blocks/`.
 */
export type PageInput = {
  locale: Locale;
  head: Omit<Page, "blocks" | "billingActive" | "offerPasskeySetup">;
  billingActive: boolean;
  shopBills?: boolean;
  identityBindingRequired?: boolean;
  privacyModeEnabled?: boolean;
  needsBinding?: boolean;
  bindingBlockId?: string;
  /** What the resource can do, as players are shown it. */
  capabilities: { power: boolean; climate: boolean; card: boolean; coin: boolean; door: boolean; table: boolean; shop?: boolean };
  shop?: ShopConfig;
  shopAssetNames?: Record<string, string>;
  /** What is left of the products the kiosk counts, by product id. */
  shopStock?: Record<string, number>;
  /** What `receipt` shows. */
  shopOrder?: ShopOrder;
  shopQuote?: string;
  billed: boolean;
  cardCapture: boolean;
  /** Which of the shop's location checks apply: the door and entry are "checkin", the rest "machine". */
  geo: { checkin: boolean; machine: boolean };
  signedIn: boolean;
  gate: "ready" | "binding" | "entry" | "disabled";
  billing: {
    error?: { message: string };
    rules?: unknown;
    preview?: { revision?: unknown; started?: readonly { planName: string; pricingTierName?: string; pricingTierId?: string | null }[]; kept?: readonly { planName: string; pricingTierName?: string; pricingTierId?: string | null }[] } | undefined;
  } | null;
  power: "on" | "off" | null;
  climate: ClimateState | null;
  coinFull: boolean;
  /** A direct-connected IO has not connected, so nothing can reach the machine yet. */
  ioWaiting: boolean;
  table: { capacity: number; seats: Array<{ name: string; mine: boolean; playing: boolean }> } | null;
  /** The launcher's games as this player has them; null or absent when the page shows nothing of them. */
  games?: GameState | null;
};

export function renderPage(input: PageInput): Page {
  const { head, billingActive } = input;
  const blocks = pageBlocks(input);
  // Only offered to a player who can use the shop: not while signing in, binding, or disabled.
  const offerPasskeySetup =
    input.gate !== "binding" && input.gate !== "disabled" && !input.needsBinding &&
    !blocks.some((block) => block.kind === "signin" || block.id === "empty");
  const accountMenu = input.signedIn
    ? accountMenuFor(translator(input.locale), {
      billingActive,
      shopBills: input.shopBills ?? (input.billed || billingActive),
      identityBindingRequired: input.identityBindingRequired,
      includeBillTab: true,
      privacyModeEnabled: input.privacyModeEnabled,
      shopMenuAvailable: input.gate !== "binding" && input.gate !== "disabled" && !input.needsBinding,
    })
    : undefined;
  // Only someone already using the resource switches its game, and not while it is off.
  const using = input.signedIn && input.gate === "ready" && !(input.capabilities.power && input.power === "off");
  const picker = using ? gamePicker(input, translator(input.locale)) : null;
  const shopFooter = input.shop && input.signedIn && input.gate === "ready" ? shopBlocks(input).footer : undefined;
  return { ...head, ...(shopFooter ? { footer: shopFooter } : {}), clientNotices: clientNotices(input.locale), billingActive, offerPasskeySetup, ...(accountMenu ? { accountMenu } : {}),
    blocks: picker ? [...blocks, picker] : blocks };
}

function pageBlocks(input: PageInput): PageBlock[] {
  const t = translator(input.locale);
  const { capabilities: cap, geo } = input;
  // A resource with no hardware and no plan has nothing to sign in for.
  if (!Object.values(cap).some(Boolean) && !input.billed && !input.games) return [nothingHere(t)];
  if (!input.signedIn) return [signInBlock(t)];
  if (input.gate === "disabled") return [disabledBlock(t)];
  if (input.gate === "binding") return [bindingBlock(t, input.bindingBlockId)];
  if (input.gate === "entry") return entryBlocks(input, t);

  const blocks: PageBlock[] = [];
  if (input.shop) blocks.push(...shopBlocks(input).blocks);
  if (cap.door) blocks.push(doorButton(t, geo.checkin));
  if (cap.climate) blocks.push(climateBlock(input.climate, geo.machine, input.locale, t));
  if (cap.power && input.power === "off") return [...blocks, ...powerOffBlocks(t, geo.machine, input.locale)];
  if (cap.table && input.table) blocks.push(...tableBlocks(input.table, t, geo.machine));
  const takes = takesCardAndCoin(input);
  if ((takes.card || takes.coin) && input.ioWaiting)
    return [...blocks, pageUi.status("io-waiting", "waiting", t("等待机台连接"))];
  if (takes.card) blocks.push(cardsBlock(input, t));
  // Auto coin adds a coin after a card; a player can still coin by hand.
  if (takes.coin) blocks.push(coinButton(t, input.coinFull, geo.machine));
  // Typing goes through the launcher, so it does not wait for the IO.
  blocks.push(...typingBlocks(input, t));
  return blocks.length ? blocks : [nothingHere(t)];
}

/** A door code as a page shows it. */
export function pageCode(locale: Locale, door: { temporaryPassword: string; expiresAt: string }): PageCode {
  const t = translator(locale);
  return {
    title: t("开门密码"), value: door.temporaryPassword, expiresAt: door.expiresAt,
    expiresLabel: t("有效期至"), hint: t("在门锁上输入密码后按 #"),
  };
}

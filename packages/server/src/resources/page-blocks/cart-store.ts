/** What a store sold by the cart is made of: the recharge sheet's and the kiosk's are the same. */
import type { PageBlock, PageButton, PageSection, PageTally, PageWhen } from "@prism/page-protocol";
import { pageUi } from "../page-ui.js";

/** One thing for sale as a tile: what it is, what it costs, and how many of it are in the cart. */
export const productTile = (id: string, title: string, price: string, quantity: PageBlock): PageSection =>
  pageUi.section(id, [quantity], { style: "tile", title, subtitle: price });

/** Tiles two to a row. */
export const productGrid = (tiles: PageSection[]): PageBlock[] => tiles.flatMap((tile, index) => index % 2
  ? [] : [pageUi.row(`row:${tile.id}`, tiles.slice(index, index + 2), "grid")]);

/** The bar under a store: what the cart adds up to and the way to pay for it, while it holds something. */
export const cartBar = (id: string, tally: PageTally, button: PageButton, when: PageWhen): PageBlock =>
  pageUi.section(id, [pageUi.row(`${id}-row`, [tally, button], "trailing")], { style: "card", when });

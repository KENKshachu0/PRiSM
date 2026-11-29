import type { PageBlock } from "@prism/page-protocol";
import type { Translate } from "../page-text.js";
import { pageUi as ui } from "../page-ui.js";

/** A round add button which grows into "− count +" once the thing is in the cart. */
export function quantityControl(t: Translate, item: {
  id: string; name: string; quantity: number; limit: number;
  actions: { add: string; remove: string };
  payload: Record<string, unknown>;
}): PageBlock {
  const labelled = (template: string) => t(template).replace("{name}", item.name);
  return ui.row(`quantity-${item.id}`, [
    ...(item.quantity ? [
      ui.button(`remove-${item.id}`, labelled("减少 {name}"), item.actions.remove, { icon: "minus", size: "icon", answerAsToast: true, payload: item.payload }),
      ui.text(`count-${item.id}`, String(item.quantity), { style: "count" }),
    ] : []),
    ui.button(`add-${item.id}`, labelled("添加 {name}"), item.actions.add, {
      icon: "plus", size: "icon", style: "primary", enabled: item.quantity < item.limit, answerAsToast: true, payload: item.payload,
    }),
  ], "inline");
}

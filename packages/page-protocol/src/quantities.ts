import type { Page, PageBlock, PageSegments, PageStepper, PageTally, PageWhen } from "./blocks";
import type { PageFieldValue } from "./form";
import { allPageBlocks, MAX_PAGE_DEPTH, walkPageBlocks } from "./tree";

type Values = Record<string, PageFieldValue>;

const quantity = (values: Values, id: string) => {
  const value = values[id];
  return typeof value === "number" ? value : 0;
};

/** Whether a section with this condition is on screen. */
export function isShown(when: PageWhen | undefined, values: Values): boolean {
  if (!when) return true;
  return "any" in when
    ? when.any.some((id) => quantity(values, id) > 0)
    : when.none.every((id) => quantity(values, id) <= 0);
}

/** The tab on screen: the one picked, or the first when the pick is not among them. */
export function pickedTab(segments: PageSegments, values: Values) {
  return segments.items.find((item) => item.id === (values[segments.id] ?? segments.selected)) ?? segments.items[0];
}

/**
 * The footer on screen: the page's own, then those of the picked tabs, without what its condition
 * hides. Empty means there is no footer.
 */
export function shownFooter(page: Pick<Page, "blocks" | "footer">, values: Values): PageBlock[] {
  const out: PageBlock[] = [...(page.footer ?? [])];
  const visit = (blocks: readonly PageBlock[], depth: number) => {
    if (depth >= MAX_PAGE_DEPTH) return;
    for (const block of blocks) {
      if (block.kind === "section" && !isShown(block.when, values)) continue;
      if (block.kind === "section" || block.kind === "row") visit(block.blocks, depth + 1);
      if (block.kind !== "segments") continue;
      const tab = pickedTab(block, values);
      if (!tab) continue;
      out.push(...(tab.footer ?? []));
      visit(tab.blocks, depth + 1);
    }
  };
  visit(page.blocks, 0);
  return out.filter((block) => block.kind !== "section" || isShown(block.when, values));
}

/** An amount of minor units as the unit writes it. */
function amountText(minor: number, scale: number, decimals: number | undefined) {
  const value = minor / scale;
  return decimals === undefined ? String(Math.round(value * 1e6) / 1e6) : value.toFixed(decimals);
}

/** What a tally says now: its title, its second line, and how many things are held. */
export function tallyOf(tally: PageTally, page: Pick<Page, "blocks" | "footer">, values: Values) {
  const steppers = new Map<string, PageStepper>();
  for (const block of walkPageBlocks(allPageBlocks(page))) if (block.kind === "stepper") steppers.set(block.id, block);
  const sums = new Map<string, number>();
  let count = 0;
  for (const stepper of steppers.values()) {
    const held = quantity(values, stepper.id);
    count += held;
    for (const { unit, value } of stepper.amounts ?? []) sums.set(unit, (sums.get(unit) ?? 0) + value * held);
  }
  const parts = tally.units.flatMap((unit) => {
    const sum = sums.get(unit.id) ?? 0;
    return sum ? [unit.template.replace("{amount}", amountText(sum, unit.scale, unit.decimals))] : [];
  });
  return {
    title: parts.join(tally.separator) || tally.emptyTitle,
    ...(tally.subtitle === undefined ? {} : { subtitle: tally.subtitle.replace("{count}", String(count)) }),
    count,
  };
}

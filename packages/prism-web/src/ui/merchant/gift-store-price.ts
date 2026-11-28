export const MAX_GIFT_STORE_PRICE_CENTS = 100_000_000;
export const MAX_GIFT_STORE_SORT_ORDER = 10_000;
export const MAX_GIFT_STORE_OFFERS = 100;

/** Validates in-progress yuan price text (non-negative, up to 2 decimal places). */
export function isValidYuanDraft(raw: string): boolean {
  return /^\d*(?:\.\d{0,2})?$/.test(raw.trim());
}

/**
 * Converts a yuan price string (e.g. "50", "19.9", "0.05") into integer cents
 * using exact decimal parsing without floating-point drift.
 * Returns null if empty, malformed, <= 0, or above MAX_GIFT_STORE_PRICE_CENTS.
 */
export function parseYuanToCents(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!/^(?:\d+(?:\.\d{0,2})?|\.\d{1,2})$/.test(trimmed)) return null;
  const normalized = trimmed.startsWith(".") ? `0${trimmed}` : trimmed;
  const [wholePart = "0", fracPart = ""] = normalized.split(".");
  if (wholePart.length > 9) return null;
  const paddedFrac = (fracPart + "00").slice(0, 2);
  const cents = Number(wholePart) * 100 + Number(paddedFrac);
  if (!Number.isSafeInteger(cents) || cents < 1 || cents > MAX_GIFT_STORE_PRICE_CENTS) {
    return null;
  }
  return cents;
}

/** Formats integer cents as clean editable yuan text (e.g. 5000 -> "50", 1990 -> "19.9", 5 -> "0.05"). */
export function centsToYuanInput(cents: number): string {
  if (!Number.isFinite(cents) || cents <= 0) return "";
  const rounded = Math.round(cents);
  const whole = Math.floor(rounded / 100);
  const frac = rounded % 100;
  if (frac === 0) return String(whole);
  if (frac % 10 === 0) return `${whole}.${Math.floor(frac / 10)}`;
  return `${whole}.${String(frac).padStart(2, "0")}`;
}

/** Formats integer cents for display as currency (e.g. 5000 -> "¥50.00"). */
export function formatCents(cents: number): string {
  if (!Number.isFinite(cents)) return "¥0.00";
  const value = Math.round(cents) / 100;
  return `¥${value.toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

/** Sorts store offers identically to the backend SQL `ORDER BY sort_order, present_id`. */
export function sortStoreOffers<T extends { sortOrder: number; presentId: string }>(
  offers: readonly T[],
): T[] {
  return [...offers].sort(
    (a, b) => a.sortOrder - b.sortOrder || a.presentId.localeCompare(b.presentId),
  );
}

/** Groups already-sorted offers by trimmed section name while preserving first-seen section order. */
export function groupOffersBySection<T extends { section: string }>(
  offers: readonly T[],
): Array<{ section: string; items: T[] }> {
  const groups: Array<{ section: string; items: T[] }> = [];
  const byKey = new Map<string, { section: string; items: T[] }>();
  for (const offer of offers) {
    const section = offer.section.trim();
    let bucket = byKey.get(section);
    if (!bucket) {
      bucket = { section, items: [] };
      byKey.set(section, bucket);
      groups.push(bucket);
    }
    bucket.items.push(offer);
  }
  return groups;
}

/**
 * Moves an offer up (-1) or down (+1) within its section by adjusting `sortOrder`
 * so the new visual order persists under `ORDER BY sort_order, present_id`.
 */
export function moveOfferInSection<
  T extends { presentId: string; section: string; sortOrder: number },
>(offers: readonly T[], presentId: string, direction: -1 | 1): T[] {
  const sorted = sortStoreOffers(offers);
  const target = sorted.find((o) => o.presentId === presentId);
  if (!target) return [...sorted];
  const sectionKey = target.section.trim();
  const inSection = sorted.filter((o) => o.section.trim() === sectionKey);
  const index = inSection.findIndex((o) => o.presentId === presentId);
  const swapIndex = index + direction;
  if (index < 0 || swapIndex < 0 || swapIndex >= inSection.length) return [...sorted];

  const a = inSection[index]!;
  const b = inSection[swapIndex]!;
  const updatedOrders = new Map<string, number>();

  if (a.sortOrder !== b.sortOrder) {
    updatedOrders.set(a.presentId, b.sortOrder);
    updatedOrders.set(b.presentId, a.sortOrder);
  } else {
    // Reorder inside the section and assign strictly increasing sort orders so
    // the new order is deterministic regardless of presentId tie-breaking.
    const reordered = [...inSection];
    reordered[index] = b;
    reordered[swapIndex] = a;
    const minOrder = Math.min(...inSection.map((o) => o.sortOrder));
    const maxStart = Math.max(0, MAX_GIFT_STORE_SORT_ORDER - reordered.length + 1);
    const start = Math.min(Math.max(0, minOrder), maxStart);
    reordered.forEach((item, idx) => {
      updatedOrders.set(item.presentId, start + idx);
    });
  }

  return sortStoreOffers(
    sorted.map((item) => {
      const nextOrder = updatedOrders.get(item.presentId);
      return nextOrder === undefined ? item : { ...item, sortOrder: nextOrder };
    }),
  );
}

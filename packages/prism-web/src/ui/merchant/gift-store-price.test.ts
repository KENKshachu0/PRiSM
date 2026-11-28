import { describe, expect, it } from "vitest";
import {
  centsToYuanInput,
  formatCents,
  groupOffersBySection,
  isValidYuanDraft,
  moveOfferInSection,
  parseYuanToCents,
  sortStoreOffers,
} from "./gift-store-price";

describe("gift store price helpers", () => {
  it("converts yuan strings to integer cents without floating-point drift", () => {
    expect(parseYuanToCents("0.01")).toBe(1);
    expect(parseYuanToCents(".5")).toBe(50);
    expect(parseYuanToCents("0.29")).toBe(29);
    expect(parseYuanToCents("1.15")).toBe(115);
    expect(parseYuanToCents("19.9")).toBe(1990);
    expect(parseYuanToCents("19.99")).toBe(1999);
    expect(parseYuanToCents("50")).toBe(5000);
    expect(parseYuanToCents("50.")).toBe(5000);
    expect(parseYuanToCents(" 999999.99 ")).toBe(99_999_999);
    expect(parseYuanToCents("1000000")).toBe(100_000_000);
  });

  it("rejects empty, zero, negative, over-precision, or out-of-range yuan prices", () => {
    expect(parseYuanToCents("")).toBeNull();
    expect(parseYuanToCents(".")).toBeNull();
    expect(parseYuanToCents("0")).toBeNull();
    expect(parseYuanToCents("0.00")).toBeNull();
    expect(parseYuanToCents("-10")).toBeNull();
    expect(parseYuanToCents("1.234")).toBeNull();
    expect(parseYuanToCents("1000000.01")).toBeNull();
    expect(parseYuanToCents("abc")).toBeNull();
  });

  it("validates partial yuan drafts while typing", () => {
    expect(isValidYuanDraft("")).toBe(true);
    expect(isValidYuanDraft("50")).toBe(true);
    expect(isValidYuanDraft("50.")).toBe(true);
    expect(isValidYuanDraft("50.5")).toBe(true);
    expect(isValidYuanDraft("50.55")).toBe(true);
    expect(isValidYuanDraft("50.555")).toBe(false);
    expect(isValidYuanDraft("-5")).toBe(false);
    expect(isValidYuanDraft("12a")).toBe(false);
  });

  it("formats cents cleanly for editing and display", () => {
    expect(centsToYuanInput(5000)).toBe("50");
    expect(centsToYuanInput(1990)).toBe("19.9");
    expect(centsToYuanInput(1999)).toBe("19.99");
    expect(centsToYuanInput(5)).toBe("0.05");
    expect(centsToYuanInput(0)).toBe("");
    expect(formatCents(5000)).toBe("¥50.00");
    expect(formatCents(1995)).toBe("¥19.95");
    expect(formatCents(5)).toBe("¥0.05");
  });

  it("sorts, groups, and reorders offers deterministically within a section", () => {
    const offers = [
      { presentId: "b", section: "余额充值", sortOrder: 10 },
      { presentId: "a", section: "余额充值", sortOrder: 10 },
      { presentId: "c", section: "特惠礼券", sortOrder: 5 },
    ];
    const sorted = sortStoreOffers(offers);
    expect(sorted.map((o) => o.presentId)).toEqual(["c", "a", "b"]);

    const grouped = groupOffersBySection(sorted);
    expect(grouped.map((g) => g.section)).toEqual(["特惠礼券", "余额充值"]);
    expect(grouped[1]!.items.map((o) => o.presentId)).toEqual(["a", "b"]);

    // Moving 'b' up in "余额充值" when both have sortOrder=10 reassigns distinct orders
    const moved = moveOfferInSection(sorted, "b", -1);
    const recharge = moved.filter((o) => o.section === "余额充值");
    expect(recharge.map((o) => o.presentId)).toEqual(["b", "a"]);
    expect(recharge[0]!.sortOrder).toBeLessThan(recharge[1]!.sortOrder);

    // Moving 'a' back up swaps sortOrder cleanly
    const swappedBack = moveOfferInSection(moved, "a", -1);
    expect(swappedBack.filter((o) => o.section === "余额充值").map((o) => o.presentId)).toEqual([
      "a",
      "b",
    ]);
  });
});

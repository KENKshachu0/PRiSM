import { describe, expect, test } from "bun:test";
import {
  allPageBlocks,
  buildButtonPayload,
  canSubmitButton,
  isShown,
  reconcileFieldValues,
  resolvePageImageUrl,
  shownFooter,
  tallyOf,
  walkPageBlocks,
  type Page,
  type PageBill,
  type PageBlock,
  type PageButton,
  type PageList,
  type PageTally,
} from "../src";

describe("page protocol rules", () => {
  const submitButton: PageButton = {
    kind: "button",
    id: "submit",
    label: "提交",
    style: "primary",
    enabled: true,
    action: "custom.submit",
    requires: "agree",
    collect: ["code", "slot", "notify", "agree"],
    payload: { expectedVersion: 9, code: "SERVER_FIXED" },
    needsLocation: false,
  };

  const blocks: PageBlock[] = [
    {
      kind: "section",
      id: "outer",
      style: "card",
      blocks: [
        { kind: "input", id: "code", name: "code", defaultValue: "0042", required: true, maxLength: 6 },
        {
          kind: "select",
          id: "slot",
          name: "slotId",
          required: true,
          defaultValue: "a",
          options: [
            { value: "a", label: "A" },
            { value: "disabled", label: "Disabled", disabled: true },
          ],
        },
        { kind: "toggle", id: "notify", name: "notifyMe", label: "Notify", defaultValue: true, required: true },
        { kind: "consent", id: "agree", text: "Agree" },
        { kind: "row", id: "actions", blocks: [submitButton] },
      ],
    },
  ];

  test("walks nested containers and caps depth at 8", () => {
    expect(walkPageBlocks(blocks).map((b) => b.id)).toEqual(["outer", "code", "slot", "notify", "agree", "actions", "submit"]);
    let node: PageBlock = { kind: "text", id: "leaf", text: "end" };
    for (let i = 9; i >= 0; i--) node = { kind: "section", id: `d${i}`, blocks: [node] };
    expect(walkPageBlocks([node]).map((b) => b.id)).toEqual(["d0", "d1", "d2", "d3", "d4", "d5", "d6", "d7"]);
  });

  test("walks a row's swiped-for action like any other button", () => {
    const row: PageBlock = { kind: "row", id: "line", blocks: [], swipe: { kind: "button", id: "swipe-line", label: "删除", action: "remove", enabled: true, needsLocation: false } };
    expect(walkPageBlocks([row]).map((b) => b.id)).toEqual(["line", "swipe-line"]);
  });

  test("reconciles form defaults, preserves user edits, resets mismatched types, and prunes removed IDs", () => {
    const initial = reconcileFieldValues(blocks, { stale: "drop-me", code: false as unknown as string, slot: "a" });
    expect(initial).toEqual({ code: "0042", slot: "a", notify: true, agree: false });

    const edited = reconcileFieldValues(blocks, { ...initial, code: "0099", agree: true });
    expect(edited).toEqual({ code: "0099", slot: "a", notify: true, agree: true });
  });

  test("validates required input, select, toggle, consent, and requires before enabling submit", () => {
    expect(canSubmitButton(submitButton, blocks, { code: "0042", slot: "a", notify: true, agree: false })).toBe(false);
    expect(canSubmitButton(submitButton, blocks, { code: "   ", slot: "a", notify: true, agree: true })).toBe(false);
    expect(canSubmitButton(submitButton, blocks, { code: "0042", slot: "disabled", notify: true, agree: true })).toBe(false);
    expect(canSubmitButton(submitButton, blocks, { code: "0042", slot: "a", notify: false, agree: true })).toBe(false);
    expect(canSubmitButton(submitButton, blocks, { code: "0042", slot: "a", notify: true, agree: true })).toBe(true);
    expect(canSubmitButton({ ...submitButton, enabled: false }, blocks, { code: "0042", slot: "a", notify: true, agree: true })).toBe(false);
  });

  test("merges collected fields first, then static button.payload, then consent: true", () => {
    const payload = buildButtonPayload(submitButton, blocks, { code: "0099", slot: "a", notify: true, agree: true });
    expect(payload).toEqual({
      code: "SERVER_FIXED",
      slotId: "a",
      notifyMe: true,
      agree: true,
      expectedVersion: 9,
      consent: true,
    });
  });

  test("resolves safe image URLs and rejects unsafe schemes", () => {
    expect(resolvePageImageUrl("/assets/hero.png", "https://prism.test/t/s/m")).toBe("https://prism.test/assets/hero.png");
    expect(resolvePageImageUrl("https://cdn.example.com/a.webp", "https://prism.test")).toBe("https://cdn.example.com/a.webp");
    expect(resolvePageImageUrl("http://localhost:5173/a.png", "http://localhost:5173/t/s/m")).toBe("http://localhost:5173/a.png");
    expect(resolvePageImageUrl("//evil.com/a.png", "https://prism.test")).toBeNull();
    expect(resolvePageImageUrl("http://evil.com/a.png", "https://prism.test")).toBeNull();
    expect(resolvePageImageUrl("javascript:alert(1)", "https://prism.test")).toBeNull();
    expect(resolvePageImageUrl("data:image/png;base64,YQ==", "https://prism.test")).toBeNull();
    expect(resolvePageImageUrl("data:image/svg+xml,<svg/>", "https://prism.test")).toBeNull();
  });

  test("walks body and footer blocks together for forms and sticky footer buttons", () => {
    const footerSubmit: PageButton = {
      kind: "button",
      id: "checkout",
      label: "结账",
      style: "primary",
      action: "checkout.confirm",
      enabled: true,
      collect: ["note"],
      needsLocation: false,
    };
    const billBlock: PageBill = {
      kind: "bill",
      id: "bill",
      mode: "live",
      billingInputs: { playerId: "p1", billingSnapshot: {} },
      labels: {
        totalLabel: "合计",
        legendLabel: "图例",
        billingLegend: "计费",
        cappedLegend: "封顶中",
        settledTitle: "结账成功",
        balanceAfterLabel: "结账后余额",
        headings: { current: "现在", end: "结束计费", start: "开始计费", switch: "切换计费规则", over: "封顶结束" },
        capFullSuffix: "已满",
        capUntilLabel: "封顶到",
        newDayLabel: "新的一天",
        hourUnit: "小时",
        minuteUnit: "分钟",
        billingUnitLabel: "个计费单位",
        estimateError: "账单预估失败，请刷新后重试",
        retryLabel: "重试",
      },
    };
    const listBlock: PageList = {
      kind: "list",
      id: "history",
      items: [{
        id: "c1",
        group: "10月21日",
        title: "09:00 – 10:00",
        titleMeta: "1小时",
        subtitle: "资产结算",
        trailing: "12.00",
        trailingStrikethrough: "18.00",
        open: { view: "history", item: "c1" },
      }],
      emptyText: "暂无结账记录",
      emptyIcon: "receipt",
    };
    const page: Pick<Page, "blocks" | "footer"> = {
      blocks: [
        billBlock,
        listBlock,
        { kind: "input", id: "note", name: "note", required: true },
      ],
      footer: [footerSubmit],
    };
    const combined = allPageBlocks(page);
    expect(combined.map((entry) => entry.id)).toEqual(["bill", "history", "note", "checkout"]);
    expect(reconcileFieldValues(combined, {})).toEqual({ note: "" });
    expect(canSubmitButton(footerSubmit, combined, { note: "" })).toBe(false);
    expect(canSubmitButton(footerSubmit, combined, { note: "ok" })).toBe(true);
    expect(buildButtonPayload(footerSubmit, combined, { note: "ok" })).toEqual({ note: "ok" });
    expect(allPageBlocks({ blocks: [billBlock] }).map((entry) => entry.id)).toEqual(["bill"]);
  });
});

describe("upload field", () => {
  const upload: PageBlock = {
    kind: "upload", id: "proofs", name: "proofs", label: "上传", required: true, maxFiles: 4, maxBytes: 1024,
    addLabel: "添加", previewLabel: "预览", removeLabel: "移除", closeLabel: "关闭",
    errors: { unsupported: "格式", tooLarge: "过大", unreadable: "读取失败", tooMany: "过多" },
  };
  const send: PageButton = {
    kind: "button", id: "send", label: "提交", enabled: true, action: "gift.purchase",
    collect: ["proofs"], payload: { quote: "q" }, needsLocation: false,
  };

  test("starts empty, blocks submit until picked and sends every picture under its name", () => {
    const blocks = [upload, send];
    const empty = reconcileFieldValues(blocks, {});
    expect(empty).toEqual({ proofs: [] });
    expect(canSubmitButton(send, blocks, empty)).toBe(false);
    const pictures = ["data:image/png;base64,YQ==", "data:image/png;base64,Yg=="];
    const picked = reconcileFieldValues(blocks, { proofs: pictures });
    expect(picked.proofs).toBe(pictures);
    expect(canSubmitButton(send, blocks, picked)).toBe(true);
    expect(buildButtonPayload(send, blocks, picked)).toEqual({ proofs: pictures, quote: "q" });
  });

  test("does not carry pictures over to another field", () => {
    expect(reconcileFieldValues([{ ...upload, id: "other" } as PageBlock], { proofs: ["data:image/png;base64,YQ=="] }))
      .toEqual({ other: [] });
  });
});

describe("quantities and held tabs", () => {
  const stepper = (id: string, amounts: Array<{ unit: string; value: number }>, max = 5): PageBlock =>
    ({ kind: "stepper", id, name: id, value: 0, max, addLabel: "+", removeLabel: "-", amounts });
  const tally: PageTally = {
    kind: "tally", id: "total", separator: " + ", emptyTitle: "购物车", subtitle: "{count} 件",
    units: [{ id: "cny", template: "¥{amount}", scale: 100, decimals: 2 }, { id: "coin", template: "{amount} 币", scale: 100 }],
  };
  const a = stepper("a", [{ unit: "cny", value: 1050 }]);
  const b = stepper("b", [{ unit: "coin", value: 250 }, { unit: "cny", value: 10 }]);
  const page = {
    blocks: [{
      kind: "segments", id: "tabs", selected: "one",
      items: [
        { id: "one", label: "1", blocks: [a] },
        // The same quantity under a second tab, which also has a bar of its own.
        { id: "two", label: "2", blocks: [a, b], footer: [{ kind: "section", id: "bar", when: { any: ["a", "b"] }, blocks: [tally] }] },
      ],
    }] as PageBlock[],
  };

  test("the picked tab and the quantities are kept like form values, within their limits", () => {
    expect(reconcileFieldValues(page.blocks, {})).toEqual({ tabs: "one", a: 0, b: 0 });
    expect(reconcileFieldValues(page.blocks, { tabs: "two", a: 9, b: 2 })).toEqual({ tabs: "two", a: 5, b: 2 });
    // A tab that has gone falls back to the page's.
    expect(reconcileFieldValues(page.blocks, { tabs: "gone" }).tabs).toBe("one");
  });

  test("a tally counts each quantity once, in its units' order and writing", () => {
    expect(tallyOf(tally, page, { a: 2, b: 1 })).toEqual({ title: "¥21.10 + 2.5 币", subtitle: "3 件", count: 3 });
    expect(tallyOf(tally, page, { a: 0, b: 0 })).toEqual({ title: "购物车", subtitle: "0 件", count: 0 });
  });

  test("a footer is the picked tab's, without what the quantities hide", () => {
    expect(shownFooter(page, { tabs: "two", a: 1 }).map((block) => block.id)).toEqual(["bar"]);
    expect(shownFooter(page, { tabs: "two", a: 0, b: 0 })).toEqual([]);
    expect(shownFooter(page, { tabs: "one", a: 1 })).toEqual([]);
    expect(isShown({ none: ["a", "b"] }, { a: 0 })).toBe(true);
    expect(isShown({ none: ["a", "b"] }, { b: 1 })).toBe(false);
  });
});

import {
  DEFAULT_SHOP_MODEL_CONTEXT_WINDOW,
  DEFAULT_SHOP_MODEL_MAX_TOKENS,
  MAX_SHOP_MODEL_CONTEXT_WINDOW,
  MAX_SHOP_MODEL_MAX_TOKENS,
  MIN_SHOP_MODEL_CONTEXT_WINDOW,
  MIN_SHOP_MODEL_MAX_TOKENS,
  normalizeModelEndpoint,
  resolveChatCompletionsUrl,
  resolveModelsUrl,
  shopModelSchema,
} from "../src/resources/shop-model.js";
import { expect, spyOn, test } from "bun:test";
import {
  PROOF_MODEL_MAX_TOKENS,
  buildProofSystemPrompt,
  extractOrderNumberDate,
  reviewPaymentProofs,
  validateReceipt,
} from "../src/resources/proof-verification.js";
const receipt = { status: "ok" as const, amountCents: 1000, platform: "wechat" as const, orderNumber: "12345678901234567890", paymentTime: "2026-11-28T23:55:00", tampering: "none" as const, orderNumberTime: "match" as const, synthid: "unavailable" as const };
const now = new Date("2026-11-28T15:20:00Z"); // Tokyo November 29, 00:20

test("dated payment is authoritative, must be within the past 30 minutes including midnight", () => {
  expect(validateReceipt(receipt, "Asia/Tokyo", now)).toEqual(receipt);
  expect(() => validateReceipt({ ...receipt, paymentTime: "2026-11-28T23:50:00" }, "Asia/Tokyo", now)).not.toThrow();
  for (const overrides of [
    { tampering: "suspected" }, { tampering: "uncertain" },
    { paymentTime: "2026-11-28T23:49:59" }, { paymentTime: "2026-11-29T00:20:01" },
    { paymentTime: "2026-11-27T23:55:00" }, { paymentTime: "2026-02-30T00:10:00" },
    { status: "invalid" },
  ]) expect(() => validateReceipt({ ...receipt, ...overrides }, "Asia/Tokyo", now)).toThrow("staff");
});
test("incomplete fields ask for a new screenshot rather than contacting staff", () => {
  for (const value of [null, { status: "incomplete" }, { ...receipt, paymentTime: undefined }, { ...receipt, paymentTime: "23:55" }, { ...receipt, orderNumber: "?" }]) {
    expect(() => validateReceipt(value, "Asia/Tokyo", now)).toThrow("重新上传");
  }
});
test("suspected tampering takes priority even if payment fields are missing", () => {
  for (const tampering of ["suspected", "uncertain"]) {
    expect(() => validateReceipt({ status: "incomplete", tampering }, "Asia/Tokyo", now)).toThrow("staff");
  }
});
test("receipts without a status bar clock are accepted when payment details are complete", () => {
  expect(() => validateReceipt(receipt, "Asia/Tokyo", now)).not.toThrow();
});
test("model configuration requires HTTPS and rejects credentials and local addresses", () => {
  for (const endpoint of ["http://example.com", "https://localhost", "https://127.0.0.1", "https://user:pass@example.com"]) expect(shopModelSchema.safeParse({ endpoint, model: "vision", apiKey: "key" }).success).toBe(false);
});

test("model endpoint normalizes base URLs and resolves completions and models paths", () => {
  expect(normalizeModelEndpoint("https://ai.neri.moe/")).toBe("https://ai.neri.moe");
  expect(normalizeModelEndpoint("https://ai.neri.moe/v1/")).toBe("https://ai.neri.moe/v1");
  expect(normalizeModelEndpoint("https://ai.neri.moe/v1/chat/completions")).toBe("https://ai.neri.moe/v1");
  expect(normalizeModelEndpoint("https://ai.neri.moe/v1/models")).toBe("https://ai.neri.moe/v1");
  expect(resolveChatCompletionsUrl("https://ai.neri.moe")).toBe("https://ai.neri.moe/v1/chat/completions");
  expect(resolveChatCompletionsUrl("https://ai.neri.moe/v1")).toBe("https://ai.neri.moe/v1/chat/completions");
  expect(resolveChatCompletionsUrl("https://ai.neri.moe/v1/chat/completions")).toBe("https://ai.neri.moe/v1/chat/completions");
  expect(resolveChatCompletionsUrl("https://ark.example.com/api/v3")).toBe("https://ark.example.com/api/v3/chat/completions");
  expect(resolveModelsUrl("https://ai.neri.moe")).toBe("https://ai.neri.moe/v1/models");
  expect(resolveModelsUrl("https://ai.neri.moe/v1")).toBe("https://ai.neri.moe/v1/models");
  expect(resolveModelsUrl("https://ark.example.com/api/v3")).toBe("https://ark.example.com/api/v3/models");
});

test("recipient keywords apply to both platforms and require visible recipient details", () => {
  const recipients = { keywords: ["月见游戏室", "SHOP-ID", "支付宝店名"] };
  expect(() => validateReceipt({ ...receipt, recipient: "收款方：月见游戏室" }, "Asia/Tokyo", now, recipients)).not.toThrow();
  expect(() => validateReceipt({ ...receipt, recipient: "ＳＨＯＰ－ＩＤ" }, "Asia/Tokyo", now, recipients)).not.toThrow();
  expect(() => validateReceipt(receipt, "Asia/Tokyo", now, recipients)).toThrow("重新上传");
  // Even if the model claims match, a missing recipient still asks for a complete screenshot.
  expect(() => validateReceipt({ ...receipt, recipient: null, recipientMatch: "match" }, "Asia/Tokyo", now, recipients)).toThrow("重新上传");
  expect(() => validateReceipt({ ...receipt, recipient: "支付宝店名" }, "Asia/Tokyo", now, recipients)).not.toThrow();
  expect(() => validateReceipt({ ...receipt, platform: "alipay", recipient: "月见游戏室" }, "Asia/Tokyo", now, recipients)).not.toThrow();
  // Model-assisted visual match accepts font/OCR or masked-name variants when literal recipient is present.
  expect(() => validateReceipt({
    ...receipt,
    recipient: "月见游成室",
    recipientMatch: "match",
    recipientMatchReason: "花体字体导致个别字形差异，与“月见游戏室”相符",
  }, "Asia/Tokyo", now, recipients)).not.toThrow();
  expect(() => validateReceipt({
    ...receipt,
    platform: "alipay",
    recipient: "支付宝*名",
    recipientMatch: "match",
    recipientMatchReason: "星号脱敏与“支付宝店名”相符",
  }, "Asia/Tokyo", now, recipients)).not.toThrow();
  expect(() => validateReceipt({ ...receipt, recipient: "其他店铺" }, "Asia/Tokyo", now, recipients)).toThrow("staff");
  expect(() => validateReceipt({
    ...receipt,
    recipient: "其他店铺",
    recipientMatch: "mismatch",
    recipientMatchReason: "名称完全不同",
  }, "Asia/Tokyo", now, recipients)).toThrow("staff");
});

test("buildProofSystemPrompt structures rules and embeds configured recipient keywords", () => {
  const withKeywords = buildProofSystemPrompt({ keywords: ["月见游戏室", "SHOP-ID"] });
  expect(withKeywords).toContain("### 1. SynthID 水印检测");
  expect(withKeywords).toContain("### 4. 收款方提取与核对");
  expect(withKeywords).toContain(JSON.stringify(["月见游戏室", "SHOP-ID"]));
  expect(withKeywords).toContain("recipientMatch");
  expect(withKeywords).toContain('"status":"invalid","reason"');
  expect(withKeywords).toContain('"status":"incomplete","reason"');

  const withoutKeywords = buildProofSystemPrompt({ keywords: [] });
  expect(withoutKeywords).toContain("### 4. 收款方提取");
  expect(withoutKeywords).toContain("当前未配置收款方名单");
});

test("model-provided failure reasons are appended to rejection details", () => {
  const captureReason = (fn: () => unknown) => {
    try {
      fn();
      return null;
    } catch (error) {
      return (error as { reason?: string }).reason ?? null;
    }
  };
  expect(captureReason(() => validateReceipt({ status: "invalid", reason: "截图为退款页面" }, "Asia/Tokyo", now)))
    .toBe("不是有效的微信或支付宝成功支付凭证（截图为退款页面）");
  expect(captureReason(() => validateReceipt({ status: "incomplete", reason: "缺少完整订单号" }, "Asia/Tokyo", now)))
    .toBe("缺少或无法识别完整的支付信息，请重新上传（缺少完整订单号）");
  expect(captureReason(() => validateReceipt({ ...receipt, tampering: "suspected", reason: "金额区域有涂抹痕迹" }, "Asia/Tokyo", now)))
    .toBe("模型发现疑似篡改迹象（金额区域有涂抹痕迹）");
  expect(captureReason(() => validateReceipt({ ...receipt, orderNumberTime: "mismatch", reason: "订单号日期与支付时间相差两天" }, "Asia/Tokyo", now)))
    .toBe("订单号内含的时间与支付时间不符（订单号日期与支付时间相差两天）");
});

test("an order number must agree with the payment time, and SynthID counts only when the model can check it", () => {
  expect(() => validateReceipt({ ...receipt, orderNumberTime: "mismatch" }, "Asia/Tokyo", now)).toThrow("staff");
  expect(() => validateReceipt({ ...receipt, orderNumberTime: "none" }, "Asia/Tokyo", now)).not.toThrow();
  // Leaving the comparison out is not passing it.
  expect(() => validateReceipt({ ...receipt, orderNumberTime: undefined }, "Asia/Tokyo", now)).toThrow("重新上传");
  expect(() => validateReceipt({ ...receipt, synthid: "detected" }, "Asia/Tokyo", now)).toThrow("staff");
  expect(() => validateReceipt({ status: "incomplete", synthid: "detected" }, "Asia/Tokyo", now)).toThrow("staff");
  for (const synthid of ["not_detected", "unavailable", undefined, null, "no tool"]) {
    expect(() => validateReceipt({ ...receipt, synthid }, "Asia/Tokyo", now)).not.toThrow();
  }
});

test("extracts Beijing-time order dates per platform and rejects invalid or unrecognized formats cleanly", () => {
  expect(extractOrderNumberDate("wechat", "18000090882026112930012798013223")).toBe("2026-11-29");
  expect(extractOrderNumberDate("wechat", "4200002456202611301234567890")).toBe("2026-11-30");
  expect(extractOrderNumberDate("alipay", "20261128200040011100670077098314")).toBe("2026-11-28");
  expect(extractOrderNumberDate("wechat", "12345678901234567890")).toBeNull();
  expect(extractOrderNumberDate("alipay", "12345678901234567890")).toBeNull();
  expect(extractOrderNumberDate("alipay", "20260230200040011100670077098314")).toBeNull();
});

test("enforces Beijing-time order number date against shop-timezone paymentTime even when the model marks match", () => {
  // Tampered WeChat receipt: order number embeds 2026-11-29 (CST), payment time is 2026-11-30 17:09:03 JST (16:09 CST).
  expect(() => validateReceipt({
    ...receipt,
    platform: "wechat",
    orderNumber: "18000090882026112930012798013223",
    paymentTime: "2026-11-30T17:09:03",
    orderNumberTime: "match",
  }, "Asia/Tokyo", new Date("2026-11-30T08:15:00Z"))).toThrow("staff");

  // Real Alipay receipt: order number embeds 2026-11-28 (CST), payment time is 2026-11-28 21:04:54 JST (20:04 CST).
  expect(() => validateReceipt({
    ...receipt,
    platform: "alipay",
    orderNumber: "20261128200040011100670077098314",
    paymentTime: "2026-11-28T21:04:54",
    orderNumberTime: "match",
  }, "Asia/Tokyo", new Date("2026-11-28T12:10:00Z"))).not.toThrow();

  // Tokyo midnight boundary: 2026-11-30 00:15 JST is still 2026-11-29 23:15 CST -> matches 20261129.
  const tokyoMidnightNow = new Date("2026-11-29T15:20:00Z"); // 2026-11-30 00:20 JST / 2026-11-29 23:20 CST
  for (const [platform, orderNumber] of [
    ["wechat", "18000090882026112930012798013223"],
    ["alipay", "20261129200040011100670077098314"],
  ] as const) {
    expect(() => validateReceipt({
      ...receipt,
      platform,
      orderNumber,
      paymentTime: "2026-11-30T00:15:00",
      orderNumberTime: "match",
    }, "Asia/Tokyo", tokyoMidnightNow)).not.toThrow();
  }

  // Beijing midnight-crossing grace window: 2026-11-30 01:15 JST is 2026-11-30 00:15 CST -> allows 20261129.
  expect(() => validateReceipt({
    ...receipt,
    platform: "wechat",
    orderNumber: "18000090882026112930012798013223",
    paymentTime: "2026-11-30T01:15:00",
    orderNumberTime: "match",
  }, "Asia/Tokyo", new Date("2026-11-29T16:20:00Z"))).not.toThrow();

  // Past Beijing midnight grace window: 2026-11-30 02:05 JST is 2026-11-30 01:05 CST -> rejects 20261129.
  expect(() => validateReceipt({
    ...receipt,
    platform: "alipay",
    orderNumber: "20261129200040011100670077098314",
    paymentTime: "2026-11-30T02:05:00",
    orderNumberTime: "match",
  }, "Asia/Tokyo", new Date("2026-11-29T17:10:00Z"))).toThrow("staff");

  // Order number date later than Beijing payment date -> rejects.
  expect(() => validateReceipt({
    ...receipt,
    platform: "alipay",
    orderNumber: "20261130200040011100670077098314",
    paymentTime: "2026-11-29T23:55:00",
    orderNumberTime: "match",
  }, "Asia/Tokyo", new Date("2026-11-29T15:00:00Z"))).toThrow("staff");
});

test("extractProof defaults to 32K max_tokens, respects custom maxTokens, and reviewPaymentProofs surfaces errorDetail", async () => {
  const sentBodies: Record<string, unknown>[] = [];
  const fetchMock = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (_input: string | URL | Request, init?: RequestInit) => {
        sentBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return Response.json({
          choices: [{ message: { content: "", reasoning_content: "thinking until capped..." } }],
        });
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  try {
    const dummyDb = {
      prepare: () => ({
        bind: () => ({
          first: async () => ({ value_json: JSON.stringify({ keywords: ["月见游戏室"] }) }),
        }),
      }),
    } as unknown as Parameters<typeof reviewPaymentProofs>[0];
    const reviewed = await reviewPaymentProofs(
      dummyDb,
      "shop-1",
      { endpoint: "https://ai.example.com/v1", model: "deepseek-flash", apiKey: "sk-test" },
      ["data:image/png;base64,iVBORw0KGgo="],
      1000,
      "Asia/Shanghai",
    );
    expect(sentBodies[0]?.max_tokens).toBe(PROOF_MODEL_MAX_TOKENS);
    expect(PROOF_MODEL_MAX_TOKENS).toBe(DEFAULT_SHOP_MODEL_MAX_TOKENS);
    expect(DEFAULT_SHOP_MODEL_MAX_TOKENS).toBe(32768);
    expect((sentBodies[0]?.messages as Array<{ content: string }>)[0]?.content).toContain("月见游戏室");
    expect(reviewed.passed).toBe(false);
    expect(reviewed.reasons).toEqual(["模型请求失败或返回格式无效，请检查模型连接"]);
    expect("errorDetail" in reviewed ? reviewed.errorDetail : undefined).toBe("模型思考内容占满了输出上限，未返回正文");

    await reviewPaymentProofs(
      dummyDb,
      "shop-1",
      { endpoint: "https://ai.example.com/v1", model: "deepseek-flash", apiKey: "sk-test", maxTokens: 65536 },
      ["data:image/png;base64,iVBORw0KGgo="],
      1000,
      "Asia/Shanghai",
    );
    expect(sentBodies[1]?.max_tokens).toBe(65536);
  } finally {
    fetchMock.mockRestore();
  }
});

test("shopModelSchema validates optional maxTokens and contextWindow bounds", () => {
  const base = { endpoint: "https://ai.example.com/v1", model: "deepseek-flash", apiKey: "sk-test" };
  expect(DEFAULT_SHOP_MODEL_CONTEXT_WINDOW).toBe(262144);
  expect(shopModelSchema.safeParse(base).success).toBe(true);
  expect(shopModelSchema.safeParse({ ...base, maxTokens: MIN_SHOP_MODEL_MAX_TOKENS }).success).toBe(true);
  expect(shopModelSchema.safeParse({ ...base, maxTokens: MAX_SHOP_MODEL_MAX_TOKENS }).success).toBe(true);
  expect(shopModelSchema.safeParse({ ...base, contextWindow: MAX_SHOP_MODEL_CONTEXT_WINDOW }).success).toBe(true);
  expect(shopModelSchema.safeParse({ ...base, contextWindow: MIN_SHOP_MODEL_CONTEXT_WINDOW, maxTokens: MIN_SHOP_MODEL_CONTEXT_WINDOW }).success).toBe(true);
  for (const invalid of [0, MIN_SHOP_MODEL_MAX_TOKENS - 1, MAX_SHOP_MODEL_MAX_TOKENS + 1, 1024.5, -1]) {
    expect(shopModelSchema.safeParse({ ...base, maxTokens: invalid }).success).toBe(false);
  }
  for (const invalid of [0, MIN_SHOP_MODEL_CONTEXT_WINDOW - 1, MAX_SHOP_MODEL_CONTEXT_WINDOW + 1, 4096.5, -1]) {
    expect(shopModelSchema.safeParse({ ...base, contextWindow: invalid }).success).toBe(false);
  }
  // maxTokens cannot exceed contextWindow (either explicitly or against default maxTokens 32768).
  expect(shopModelSchema.safeParse({ ...base, contextWindow: 16384 }).success).toBe(false);
  expect(shopModelSchema.safeParse({ ...base, contextWindow: 16384, maxTokens: 32768 }).success).toBe(false);
  expect(shopModelSchema.safeParse({ ...base, contextWindow: 16384, maxTokens: 8192 }).success).toBe(true);
});
